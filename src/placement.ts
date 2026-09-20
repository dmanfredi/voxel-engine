/**
 * Gameplay-level block placement. Composes rules that a gameplay action
 * (player right-click, auto-scaffold, future enemy AI, etc.) should respect
 * when putting a block in the world.
 *
 * `world.setBlock` remains the low-level mutation primitive — engine-level
 * code (terrain gen, chunk streaming) calls that directly. This wrapper is
 * for anything representing a creature *placing* a block as a game action.
 */

import type { World } from './world';
import type { EntityManager } from './entity';
import { AIR, type BlockId } from './block';

/**
 * Attempts to place a block. Returns true if the block was placed, false if
 * a rule blocked it (currently: sphere overlap). The caller decides what to
 * do on failure (skip BP cost, play a sound, etc.).
 */
export function tryPlaceBlock(
	world: World,
	entityManager: EntityManager,
	bx: number,
	by: number,
	bz: number,
	blockId: BlockId,
): boolean {
	if (entityManager.blockIntersectsSphere(bx, by, bz)) return false;
	const ok = world.setBlock(bx, by, bz, blockId);
	if (ok) entityManager.invalidateFlowField();
	return ok;
}

/**
 * Non-mutating emptiness test: true when nothing already occupies the cell.
 *
 * Stricter than `tryPlaceBlock`, which overwrites. A batched placer needs to
 * know a cell is free *before* charging for it, and answers entity overlap
 * itself — a growth welds what it hits and builds through it.
 */
export function cellIsFree(
	world: World,
	bx: number,
	by: number,
	bz: number,
): boolean {
	return world.getBlock(bx, by, bz) === AIR;
}
