/**
 * Heat scars — shafts still hot from the carve that cut them. Purely a visual
 * afterglow: hot walls are harmless, which is why they cool to dark rather than
 * lingering in the red that means "leave this volume".
 *
 * Scars are their own list because they outlive their cause: the cube that
 * carved a shaft is reaped when its plummet bottoms out, mid-cooldown.
 *
 * No GPU dependency. `pack` lays the list out for the uniform that
 * shader/heat-scar.ts declares; main.ts owns the buffer.
 */

import { nearestWrapImage } from './world';

/** Array size baked into the uniform. A carve past this evicts the oldest scar. */
export const MAX_HEAT_SCARS = 8;
const HEAT_SCAR_SECONDS = 2.5;

// Header vec4 (count, blockSize) + two vec4s per scar. Matches `HeatScars`.
const HEADER_FLOATS = 4;
const SCAR_FLOATS = 8;
export const HEAT_SCAR_UNIFORM_FLOATS =
	HEADER_FLOATS + SCAR_FLOATS * MAX_HEAT_SCARS;

/** A square vertical shaft, in world coords. */
export interface Shaft {
	centerX: number;
	centerZ: number;
	halfWidth: number;
	topY: number;
	bottomY: number;
}

interface HeatScar extends Shaft {
	age: number;
}

export class HeatScars {
	private scars: HeatScar[] = [];

	add(shaft: Shaft): void {
		if (this.scars.length >= MAX_HEAT_SCARS) this.scars.shift();
		this.scars.push({ ...shaft, age: 0 });
	}

	update(dt: number): void {
		for (const scar of this.scars) scar.age += dt;
		this.scars = this.scars.filter((s) => s.age < HEAT_SCAR_SECONDS);
	}

	/** Positions are placed at the wrap image nearest the camera. */
	pack(
		out: Float32Array,
		cameraX: number,
		cameraZ: number,
		worldWidth: number,
		blockSize: number,
	): void {
		out[0] = this.scars.length;
		out[1] = blockSize;
		this.scars.forEach((scar, i) => {
			const o = HEADER_FLOATS + i * SCAR_FLOATS;
			out[o] = nearestWrapImage(scar.centerX, cameraX, worldWidth);
			out[o + 1] = nearestWrapImage(scar.centerZ, cameraZ, worldWidth);
			out[o + 2] = scar.halfWidth;
			out[o + 3] = scar.topY;
			out[o + 4] = scar.bottomY;
			out[o + 5] = 1 - scar.age / HEAT_SCAR_SECONDS;
		});
	}
}
