import { HEAT_STOPS } from '../heat';
import { MAX_HEAT_SCARS } from '../heat-scar';
import { f32Literal, wgslVec3 } from './shared';

function srgbToLinear(c: number): number {
	return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Piecewise-linear ramp over HEAT_STOPS, decoded to linear light. */
function buildHeatColor(): string {
	const color = (i: number): string => {
		const [, r, g, b] = HEAT_STOPS[i];
		return wgslVec3([r, g, b].map(srgbToLinear));
	};
	const steps: string[] = [];
	for (let i = 1; i < HEAT_STOPS.length; i++) {
		const lo = HEAT_STOPS[i - 1][0];
		const span = HEAT_STOPS[i][0] - lo;
		steps.push(
			`c = mix(c, ${color(i)}, saturate((h - ${f32Literal(lo)}) / ${f32Literal(span)}));`,
		);
	}
	return `
		fn heatColor(h: f32) -> vec3f {
			var c = ${color(0)};
			${steps.join('\n\t\t\t')}
			return c;
		}
	`;
}

/**
 * Light emitted by terrain near a fresh carve, in linear scene units — add it
 * before fog and tonemapping so peaks roll off toward white.
 *
 * Heat is a function of distance from the shaft's surface, not a test for which
 * faces were cut. The walls sit at distance zero, the ground around the mouth
 * picks up a rim, and the same number keeps blocks placed inside a hot shaft
 * from lighting up whole.
 *
 * Interpolate after VALUE_NOISE_WGSL.
 */
export const HEAT_SCAR_WGSL = /* wgsl */ `
	struct HeatScar {
		a: vec4f, // centerX, centerZ, halfWidth, topY
		b: vec4f, // bottomY, remaining (1 = just cut, 0 = cold), _, _
	}

	struct HeatScars {
		header: vec4f, // count, blockSize, _, _
		scars: array<HeatScar, ${String(MAX_HEAT_SCARS)}>,
	}

	@group(0) @binding(7) var<uniform> heatScars: HeatScars;

	// How far heat bleeds from the cut, in blocks.
	const SCAR_REACH: f32 = 1.4;
	// Cooling exponents: every patch starts equally hot, then falls away at its
	// own rate between these, so the walls break up instead of dimming as one.
	const SCAR_COOL_SLOW: f32 = 0.8;
	const SCAR_COOL_FAST: f32 = 2.6;
	// Same idea across distance: a ragged rim rather than an even halo.
	const SCAR_RIM_SOFT: f32 = 1.6;
	const SCAR_RIM_HARD: f32 = 3.4;
	const SCAR_INTENSITY: f32 = 5.0;

	${buildHeatColor()}

	fn heatScarGlow(worldPos: vec3f) -> vec3f {
		var glow = vec3f(0.0);
		let count = u32(heatScars.header.x);
		let block = heatScars.header.y;
		let reach = SCAR_REACH * block;
		for (var i = 0u; i < count; i++) {
			let scar = heatScars.scars[i];
			let hw = scar.a.z;
			let local = worldPos - vec3f(scar.a.x, scar.a.w, scar.a.y);
			// Box signed distance, folded so inside and outside both measure
			// distance from the shaft's surface.
			let q = vec3f(
				abs(local.x) - hw,
				max(local.y, scar.b.x - worldPos.y),
				abs(local.z) - hw,
			);
			// The largest component bounds the distance from below on either side
			// of the surface, so it rejects the bulk of terrain cheaply.
			let bound = max(q.x, max(q.y, q.z));
			if (abs(bound) >= reach) { continue; }
			let skin = abs(length(max(q, vec3f(0.0))) + min(bound, 0.0));
			let near = 1.0 - skin / reach;
			if (near <= 0.0) { continue; }

			// Shaft-local coords keep the hash inputs small and the pattern
			// identical across the world seam. Keep this continuous in position:
			// any per-block or per-face term shows up as hard seams, since a
			// small difference in cooling rate is a large one in brightness.
			let cells = local / block;
			let uneven = 0.65 * valueNoise(cells * 0.8)
				+ 0.35 * valueNoise(cells * 2.1 + vec3f(31.7));
			let heat = pow(near, mix(SCAR_RIM_SOFT, SCAR_RIM_HARD, uneven))
				* pow(scar.b.y, mix(SCAR_COOL_SLOW, SCAR_COOL_FAST, uneven));
			// Brightness falls faster than color cools, so the dull red end of
			// the ramp is dim rather than a lingering warning.
			glow += heatColor(heat) * heat * heat * heat * SCAR_INTENSITY;
		}
		return glow;
	}
`;
