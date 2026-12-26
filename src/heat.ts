/**
 * Colors of hot things. Read here by the crush flash and compiled into WGSL by
 * shader/heat-scar.ts for glowing terrain, so the two can't drift apart.
 */

/**
 * Cooling scale of hot metal, cold → hot: dull red, orange, yellow, near-white.
 * Each stop is [heat, r, g, b], authored in sRGB.
 */
export const HEAT_STOPS = [
	[0.0, 0.45, 0.04, 0.02],
	[0.35, 1.0, 0.25, 0.04],
	[0.65, 1.0, 0.6, 0.15],
	[1.0, 1.0, 0.95, 0.85],
] as const;

/** sRGB glow color for a heat level in 0..1. */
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
