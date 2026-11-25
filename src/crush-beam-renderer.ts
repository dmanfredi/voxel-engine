/**
 * Crush beam renderer — the heat-shimmer column that telegraphs a Crush cube's
 * incoming carve (shader in `shader/crush-beam.ts`).
 *
 * Refraction needs the finished frame as a texture, so this runs after the
 * main pass ends: copy the canvas, then a second pass draws one full-screen
 * triangle that re-samples the copy with distorted UVs wherever a view ray
 * crosses a beam column. Scene depth clips each column per pixel, so terrain
 * in front of the lane occludes it while the visible part still shimmers.
 * When no beam is live the copy and the pass are skipped entirely.
 *
 * This is a post-process on the resolved, tonemapped image, so it deliberately
 * draws through the canvas's plain format rather than the -srgb view the scene
 * uses: beam colors are final display values, independent of exposure and
 * tonemap mode, and tint alpha stays perceptual. Blending in linear light
 * would overpower dark surfaces.
 */

import { mat4, type Mat4, type Vec3 } from 'wgpu-matrix';
import { msaaVariants } from './render-config';
import { buildCrushBeamShader, MAX_CRUSH_BEAMS } from './shader/crush-beam';

// invViewProj (16) + eye (3) + beamCount (1) + beams (12 each). Matches `Frame`.
const FRAME_HEADER_FLOATS = 20;
const BEAM_FLOATS = 12;
const FRAME_UNIFORM_SIZE =
	(FRAME_HEADER_FLOATS + BEAM_FLOATS * MAX_CRUSH_BEAMS) * 4;

export interface CrushBeamRenderer {
	/** Keyed by scene depth sample count — the depth binding's type differs. */
	pipelines: Record<number, GPURenderPipeline>;
	bindGroupLayouts: Record<number, GPUBindGroupLayout>;
	uniformBuffer: GPUBuffer;
	f32: Float32Array<ArrayBuffer>;
	u32: Uint32Array<ArrayBuffer>;
	invViewProj: Mat4;
	sampler: GPUSampler;
	/** Copy of the finished frame the shimmer samples. Resized lazily. */
	sceneCopy: GPUTexture | null;
	/** Rebuilt whenever the scene copy or depth texture is replaced. */
	bindGroup: GPUBindGroup | null;
	boundDepth: GPUTexture | null;
}

/** One telegraph column to draw this frame, in world coords. */
export interface CrushBeam {
	centerX: number;
	centerZ: number;
	halfWidth: number;
	topY: number;
	bottomY: number;
	/** Peak refraction offset as a fraction of screen height. */
	shimmer: number;
	/** Seconds on the beam's own clock — drives the rising shimmer. */
	time: number;
	/** Straight (non-premultiplied) RGBA; alpha applies at a full-width crossing. */
	color: readonly [number, number, number, number];
	/** 0 paints `color` over the scene as a tint, 1 adds it as emitted light. */
	additive: number;
}

// Cooling scale of hot metal, cold -> hot: dull red, orange, yellow, near-white.
// Each stop is [heat, r, g, b].
const HEAT_STOPS = [
	[0.0, 0.45, 0.04, 0.02],
	[0.35, 1.0, 0.25, 0.04],
	[0.65, 1.0, 0.6, 0.15],
	[1.0, 1.0, 0.95, 0.85],
] as const;

/** Glow color for a heat level in 0..1. */
export function heatColor(heat: number): [number, number, number] {
	const h = Math.min(1, Math.max(0, heat));
	for (let i = 1; i < HEAT_STOPS.length; i++) {
		const hi = HEAT_STOPS[i];
		if (h <= hi[0]) {
			const lo = HEAT_STOPS[i - 1];
			const t = (h - lo[0]) / (hi[0] - lo[0]);
			return [
				lo[1] + (hi[1] - lo[1]) * t,
				lo[2] + (hi[2] - lo[2]) * t,
				lo[3] + (hi[3] - lo[3]) * t,
			];
		}
	}
	const top = HEAT_STOPS[HEAT_STOPS.length - 1];
	return [top[1], top[2], top[3]];
}

export function initCrushBeamRenderer(
	device: GPUDevice,
	presentationFormat: GPUTextureFormat,
): CrushBeamRenderer {
	const bindGroupLayouts: Record<number, GPUBindGroupLayout> = {};
	const pipelines = msaaVariants((sampleCount) => {
		const module = device.createShaderModule({
			label: `crush beam shader ${String(sampleCount)}x depth`,
			code: buildCrushBeamShader(sampleCount),
		});
		const bindGroupLayout = device.createBindGroupLayout({
			label: `crush beam group 0 ${String(sampleCount)}x depth`,
			entries: [
				{
					binding: 0,
					visibility: GPUShaderStage.FRAGMENT,
					buffer: { type: 'uniform' },
				},
				{
					binding: 1,
					visibility: GPUShaderStage.FRAGMENT,
					texture: { sampleType: 'float' },
				},
				{
					binding: 2,
					visibility: GPUShaderStage.FRAGMENT,
					texture: {
						sampleType: 'depth',
						multisampled: sampleCount > 1,
					},
				},
				{
					binding: 3,
					visibility: GPUShaderStage.FRAGMENT,
					sampler: { type: 'filtering' },
				},
			],
		});
		bindGroupLayouts[sampleCount] = bindGroupLayout;
		return device.createRenderPipeline({
			label: `crush beam pipeline ${String(sampleCount)}x depth`,
			layout: device.createPipelineLayout({
				bindGroupLayouts: [bindGroupLayout],
			}),
			vertex: { module, entryPoint: 'vs' },
			// The shader composites the tint itself and discards untouched
			// pixels, so it writes final color — no blend state.
			fragment: {
				module,
				entryPoint: 'fs',
				targets: [{ format: presentationFormat }],
			},
			primitive: { topology: 'triangle-list' },
		});
	});

	const uniformBuffer = device.createBuffer({
		label: 'crush beam frame uniform',
		size: FRAME_UNIFORM_SIZE,
		usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
	});
	const backing = new ArrayBuffer(FRAME_UNIFORM_SIZE);

	// Clamp so distorted UVs near the screen edge smear the border rather
	// than wrap to the opposite side.
	const sampler = device.createSampler({
		magFilter: 'linear',
		minFilter: 'linear',
		addressModeU: 'clamp-to-edge',
		addressModeV: 'clamp-to-edge',
	});

	return {
		pipelines,
		bindGroupLayouts,
		uniformBuffer,
		f32: new Float32Array(backing),
		u32: new Uint32Array(backing),
		invViewProj: mat4.create(),
		sampler,
		sceneCopy: null,
		bindGroup: null,
		boundDepth: null,
	};
}

/**
 * Composite this frame's beams over the finished frame. Call after the main
 * pass has ended — it records its own copy + pass on `encoder`. Requires the
 * canvas configured with COPY_SRC and the depth texture with TEXTURE_BINDING.
 */
export function drawCrushBeams(
	encoder: GPUCommandEncoder,
	device: GPUDevice,
	renderer: CrushBeamRenderer,
	canvasTexture: GPUTexture,
	depthTexture: GPUTexture,
	viewProjection: Mat4,
	eye: Vec3,
	beams: readonly CrushBeam[],
): void {
	const count = Math.min(beams.length, MAX_CRUSH_BEAMS);
	if (count === 0) return;

	const { width, height } = canvasTexture;
	let sceneCopy = renderer.sceneCopy;
	if (
		!sceneCopy ||
		sceneCopy.width !== width ||
		sceneCopy.height !== height
	) {
		sceneCopy?.destroy();
		sceneCopy = device.createTexture({
			label: 'crush beam scene copy',
			size: [width, height],
			format: canvasTexture.format,
			usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
		});
		renderer.sceneCopy = sceneCopy;
		renderer.bindGroup = null;
	}
	if (!renderer.bindGroup || renderer.boundDepth !== depthTexture) {
		renderer.bindGroup = device.createBindGroup({
			label: 'crush beam bind group',
			layout: renderer.bindGroupLayouts[depthTexture.sampleCount],
			entries: [
				{ binding: 0, resource: { buffer: renderer.uniformBuffer } },
				{ binding: 1, resource: sceneCopy.createView() },
				{
					binding: 2,
					resource: depthTexture.createView({ aspect: 'depth-only' }),
				},
				{ binding: 3, resource: renderer.sampler },
			],
		});
		renderer.boundDepth = depthTexture;
	}

	const { f32, u32 } = renderer;
	mat4.inverse(viewProjection, renderer.invViewProj);
	f32.set(renderer.invViewProj, 0);
	f32[16] = eye[0];
	f32[17] = eye[1];
	f32[18] = eye[2];
	u32[19] = count;
	for (let i = 0; i < count; i++) {
		const beam = beams[i];
		if (!beam) continue;
		const o = FRAME_HEADER_FLOATS + i * BEAM_FLOATS;
		f32[o] = beam.centerX;
		f32[o + 1] = beam.centerZ;
		f32[o + 2] = beam.halfWidth;
		f32[o + 3] = beam.topY;
		f32[o + 4] = beam.bottomY;
		f32[o + 5] = beam.shimmer;
		f32[o + 6] = beam.time;
		f32[o + 7] = beam.additive;
		f32[o + 8] = beam.color[0];
		f32[o + 9] = beam.color[1];
		f32[o + 10] = beam.color[2];
		f32[o + 11] = beam.color[3];
	}
	device.queue.writeBuffer(
		renderer.uniformBuffer,
		0,
		f32,
		0,
		FRAME_HEADER_FLOATS + count * BEAM_FLOATS,
	);

	encoder.copyTextureToTexture(
		{ texture: canvasTexture },
		{ texture: sceneCopy },
		[width, height],
	);

	const pass = encoder.beginRenderPass({
		label: 'crush beam pass',
		colorAttachments: [
			{
				view: canvasTexture.createView(),
				loadOp: 'load',
				storeOp: 'store',
			},
		],
	});
	pass.setPipeline(renderer.pipelines[depthTexture.sampleCount]);
	pass.setBindGroup(0, renderer.bindGroup);
	pass.draw(3);
	pass.end();
}
