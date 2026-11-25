// Crush telegraph — heat shimmer over the lane a Crush cube is about to carve.
// A full-screen composite, not geometry: each pixel intersects its view ray
// with every beam's column (slab test, no marching), clips it by scene depth,
// and takes the length of heated air the ray crosses. That length drives both
// the refraction offset into the copied frame and the beam's color, so the
// column fades softly at its silhouette and wherever terrain cuts through it,
// and works the same with the camera inside the column.
//
// A beam's color blends between a tint painted over the scene (additive = 0,
// the telegraph's warning red) and light added on top of it (additive = 1, the
// carve's glow). Added light brightens rather than paints, which is what makes
// the flash read as hot instead of as a colored overlay.
//
// Noise is sampled in beam-local coords near the visible segment's midpoint
// and scrolls upward with the beam's own clock (small values keep the hash
// stable).

// Beam array size baked into the uniform struct. Extra beams simply skip
// their visual (rare — few cubes telegraph at once).
export const MAX_CRUSH_BEAMS = 8;

/**
 * `sampleCount` is the scene depth's, which follows the MSAA setting; the beam
 * pass itself always draws single-sampled. `textureLoad`'s last argument is a
 * mip level on the single-sampled depth type and a sample index on the
 * multisampled one, so a literal 0 serves both.
 */
export function buildCrushBeamShader(sampleCount: number): string {
	const depthType =
		sampleCount > 1 ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
	return /*wgsl*/ `
	const MAX_BEAMS = ${String(MAX_CRUSH_BEAMS)}u;
	// Heat-cell frequency per world unit; Y is denser so ripples read as
	// horizontal bands rising, the way heat haze does.
	const NOISE_FREQ = vec3f(0.15, 0.26, 0.15);
	// Upward scroll of the noise field, world units per second.
	const RISE_SPEED = 60.0;
	// Noise is sampled no nearer than this along the ray (world units).
	// Heated air right around the camera — standing in the lane — would
	// otherwise stretch a few noise cells across the whole screen and read
	// as a slow swell instead of a shimmer.
	const MIN_NOISE_DIST = 60.0;

	struct Beam {
		a: vec4f,     // centerX, centerZ, halfWidth, topY
		b: vec4f,     // bottomY, shimmer (fraction of screen height), time (s), additive
		color: vec4f, // straight RGBA; alpha applies at a full-width crossing
	}

	struct Frame {
		invViewProj: mat4x4f,
		eye: vec3f,
		beamCount: u32,
		beams: array<Beam, MAX_BEAMS>,
	}

	@group(0) @binding(0) var<uniform> frame: Frame;
	@group(0) @binding(1) var sceneColor: texture_2d<f32>;
	@group(0) @binding(2) var sceneDepth: ${depthType};
	@group(0) @binding(3) var sceneSampler: sampler;

	@vertex fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
		let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
		return vec4f(p[v], 0.0, 1.0);
	}

	// Dave Hoskins' hash13 — cheap, no trig, stable for small inputs.
	fn hash13(p: vec3f) -> f32 {
		var q = fract(p * 0.1031);
		q += dot(q, q.zyx + 31.32);
		return fract((q.x + q.y) * q.z);
	}

	fn valueNoise(p: vec3f) -> f32 {
		let i = floor(p);
		let f = fract(p);
		let u = f * f * (3.0 - 2.0 * f);
		let n000 = hash13(i);
		let n100 = hash13(i + vec3f(1.0, 0.0, 0.0));
		let n010 = hash13(i + vec3f(0.0, 1.0, 0.0));
		let n110 = hash13(i + vec3f(1.0, 1.0, 0.0));
		let n001 = hash13(i + vec3f(0.0, 0.0, 1.0));
		let n101 = hash13(i + vec3f(1.0, 0.0, 1.0));
		let n011 = hash13(i + vec3f(0.0, 1.0, 1.0));
		let n111 = hash13(i + vec3f(1.0, 1.0, 1.0));
		return mix(
			mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y),
			mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y),
			u.z,
		);
	}

	// Two octaves scrolling at different rates so the field boils rather
	// than sliding up rigidly. Returns roughly [-1, 1].
	fn heatNoise(p: vec3f, t: f32) -> f32 {
		let q1 = p * NOISE_FREQ - vec3f(0.0, t * RISE_SPEED * NOISE_FREQ.y, 0.0);
		let q2 = p * NOISE_FREQ * 2.3
			- vec3f(t * 0.6, t * RISE_SPEED * NOISE_FREQ.y * 1.7, 0.0);
		return (valueNoise(q1) * 0.65 + valueNoise(q2) * 0.35) * 2.0 - 1.0;
	}

	fn worldAt(uv: vec2f, depth: f32) -> vec3f {
		let h = frame.invViewProj
			* vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
		return h.xyz / h.w;
	}

	@fragment fn fs(@builtin(position) fragCoord: vec4f) -> @location(0) vec4f {
		let dims = vec2f(textureDimensions(sceneColor));
		let uv = fragCoord.xy / dims;
		let toScene = worldAt(uv, textureLoad(sceneDepth, vec2i(fragCoord.xy), 0))
			- frame.eye;
		let sceneDist = length(toScene);
		let dir = toScene / sceneDist;
		// Slab test divides by dir; keep axis-parallel rays finite.
		let safeDir = select(vec3f(1e-6), dir, abs(dir) >= vec3f(1e-6));

		var offset = vec2f(0.0);
		// Composite as scene * keep + emit: each beam covers what's behind it
		// by its tint fraction and adds its color on top.
		var keep = 1.0;
		var emit = vec3f(0.0);
		var nearestEntry = sceneDist;
		var hit = false;
		for (var i = 0u; i < frame.beamCount; i++) {
			let beam = frame.beams[i];
			let hw = beam.a.z;
			let boxMin = vec3f(beam.a.x - hw, beam.b.x, beam.a.y - hw);
			let boxMax = vec3f(beam.a.x + hw, beam.a.w, beam.a.y + hw);
			let t0 = (boxMin - frame.eye) / safeDir;
			let t1 = (boxMax - frame.eye) / safeDir;
			let tLo = min(t0, t1);
			let tHi = max(t0, t1);
			let tEnter = max(max(tLo.x, tLo.y), max(tLo.z, 0.0));
			let tExit = min(min(tHi.x, tHi.y), min(tHi.z, sceneDist));
			if (tExit <= tEnter) { continue; }
			hit = true;
			nearestEntry = min(nearestEntry, tEnter);

			// Heated air crossed, normalized so a full-width crossing is 1.
			let density = saturate((tExit - tEnter) / (2.0 * hw));
			let origin = frame.eye - vec3f(beam.a.x, beam.a.w, beam.a.y);
			let tMid = 0.5 * (tEnter + tExit);
			// Soft top edge — no hard seam just under the cube.
			let topFade = smoothstep(0.0, hw, -(origin.y + dir.y * tMid));
			let local = origin + dir * max(tMid, MIN_NOISE_DIST);
			let t = beam.b.z;
			let n = vec2f(
				heatNoise(local, t),
				heatNoise(local + vec3f(17.3, 4.1, 9.7), t),
			);
			offset += n * (beam.b.y * density * topFade);

			// Added light roils with the heat noise so the glow isn't a flat slab.
			let additive = beam.b.w;
			let a = beam.color.a * density * (1.0 + 0.3 * n.x * additive);
			let cover = a * (1.0 - additive);
			emit = emit * (1.0 - cover) + beam.color.rgb * a;
			keep *= 1.0 - cover;
		}
		if (!hit) { discard; }

		// Offset is in screen-height units; keep it isotropic on screen.
		var sampleUV = clamp(uv + offset * vec2f(dims.y / dims.x, 1.0), vec2f(0.0), vec2f(1.0));
		// Reject samples that land on geometry in front of the heated air,
		// or foreground edges would smear into the column.
		let samplePx = vec2i(min(sampleUV * dims, dims - 1.0));
		let sampleDist = length(worldAt(sampleUV, textureLoad(sceneDepth, samplePx, 0)) - frame.eye);
		if (sampleDist < nearestEntry) { sampleUV = uv; }

		let scene = textureSampleLevel(sceneColor, sceneSampler, sampleUV, 0.0);
		return vec4f(scene.rgb * keep + emit, scene.a * keep + (1.0 - keep));
	}
`;
}
