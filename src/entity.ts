/**
 * Entity system — types, lifecycle management, and world integration.
 *
 * Enemies are defined by 4 composable axes:
 *   Shape    → mesh geometry, movement physics, behavior palette
 *   Role     → specific AI strategy from the shape's palette
 *   Material → texture, physical stats (density, speed, hardness, restitution)
 *   Size     → stat scaling (passed as `size` at spawn)
 */

import { mat4 } from 'wgpu-matrix';
import { AIR, MARBLE, BRICK, DARK_MARBLE, type BlockId } from './block';
import { CHUNK_SIZE } from './chunk';
import { createIcosphere } from './icosphere';
import { createBeveledCube } from './cube';
import {
	createEntityRenderData,
	updateEntityTransform,
	drawEntities,
	destroyEntityRenderData,
} from './entity-renderer';
import type { EntityRenderer, EntityRenderData } from './entity-renderer';
import type { CrushBeam } from './crush-beam-renderer';
import { heatColor } from './heat';
import { HeatScars, type Shaft } from './heat-scar';
import { entityPhysicsTick } from './sphere-physics';
import {
	entityCubePhysicsTick,
	startCubeTip,
	advanceCubeTip,
} from './cube-physics';
import type { TipState } from './cube-physics';
import {
	resolveSpherePair,
	resolveSphereVsCube,
	resolvePlayerVsCube,
	applyPlayerHit,
} from './entity-interactions';
import type { PlayerContext } from './entity-interactions';
import { entityAITick } from './entity-ai';
import { cubeAITick } from './cube-ai';
import { FlowField } from './flow-field';
import { nearestWrapImage, type World } from './world';

// ── Axes ────────────────────────────────────────────────────────────

export const Shape = { Sphere: 0, Cube: 1 } as const;
export type Shape = (typeof Shape)[keyof typeof Shape];

export const Role = { Rush: 0, Zone: 1, Crush: 2 } as const;
export type Role = (typeof Role)[keyof typeof Role];

export const Trait = { Breacher: 0 } as const;
export type Trait = (typeof Trait)[keyof typeof Trait];

const traitShapes: Record<Trait, readonly Shape[]> = {
	[Trait.Breacher]: [Shape.Cube],
};

/** Authoring guard shared by spawn paths and debug tools. */
export function traitSupportsShape(trait: Trait, shape: Shape): boolean {
	return traitShapes[trait].includes(shape);
}

export const Material = { Marble: 0, Brick: 1, DarkMarble: 2 } as const;
export type Material = (typeof Material)[keyof typeof Material];

// ── Material properties ─────────────────────────────────────────────
//
// Materials are split into a shared base + optional per-shape sub-objects.
// Each material identity (marble, brick, etc.) carries one MaterialBase
// (texture, density, hardness, restitution — properties the cosmetic and
// physical "what is it made of" universe of the material), plus optional
// `sphere` / `cube` blocks holding shape-specific behavioral knobs.
//
// A material can declare configs for any subset of shapes; spawning checks
// the relevant sub-object exists and throws otherwise. New shapes are
// purely additive — no existing material has to grow dummy fields, and
// shape #N just adds an optional `shape_n: ShapeNMaterial` field here.

interface MaterialBase {
	name: string;
	texLayer: number; // index into block texture array
	textureScale: number; // UV tiling density (matches block registry values)
	density: number; // drives mass = density * size^MASS_SIZE_POWER
	hardness: number; // durability multiplier (currently unused, reserved)
	restitution: number; // bounciness 0..1
}

interface SphereMaterial {
	// Sphere movement speed multiplier. Scales the rusher AI's thrust
	// acceleration; mid-air steering applies the same multiplier. Mass-
	// scaled inside `entity-ai.ts` so terminal speed stays roughly
	// mass-invariant — this knob shifts how quickly that terminal is
	// reached, not the ceiling itself.
	baseSpeed: number;
}

interface CubeMaterial {
	// Cube rotational agility — interpreted as "tips per second for a
	// reference-size (size=10) cube." So `tipSpeed = 3` means a size-10
	// cube completes a tip in ~0.33s; a size-5 cube in ~0.17s; a size-20
	// cube in ~0.67s (linear in size). Paired with `tipRate`, these two
	// knobs fully define a cube material's movement profile: `tipSpeed`
	// is how fast each tip animation plays (speed ceiling), `tipRate`
	// is how eagerly the AI fires tips (chase aggression).
	tipSpeed: number;
	// Cube AI chase aggression — interpreted as "tip attempts per
	// second" (tipInterval = 1 / tipRate). Parallel to sphere `baseSpeed`
	// but cube-specific: sphere thrust and cube discrete tipping shape
	// the feel differently enough that one shared knob would tune poorly.
	// Cranking past the tipSpeed ceiling gains nothing — no amount of
	// "attempt more often" beats "each tip takes X seconds."
	tipRate: number;
}

interface MaterialProperties {
	base: MaterialBase;
	sphere?: SphereMaterial;
	cube?: CubeMaterial;
}

// Mass = density * size^MASS_SIZE_POWER, normalized so a reference sphere
// (density 2, size 10 — roughly player-height modal size) has mass = 1. Keeps
// AI constants interpretable without re-tuning base values. Mass scales thrust
// (a = F/m) and drag's time constant, so heavier spheres accelerate AND
// decelerate slowly. Terminal speed is ~invariant across masses. Bump power
// to 2 for gentler scaling if n=3 feels too extreme; volumetric is physically
// honest but dramatic (a 2x-larger sphere is 8x heavier).
const MASS_SIZE_POWER = 2;
const MASS_REFERENCE_SIZE = 10;
const MASS_REFERENCE_DENSITY = 2;
const MASS_NORMALIZATION =
	MASS_REFERENCE_DENSITY * MASS_REFERENCE_SIZE ** MASS_SIZE_POWER;

function computeMass(density: number, size: number): number {
	return (density * size ** MASS_SIZE_POWER) / MASS_NORMALIZATION;
}

const materials: Record<Material, MaterialProperties> = {
	[Material.Marble]: {
		base: {
			name: 'marble',
			texLayer: MARBLE,
			textureScale: 6,
			density: 2.7,
			hardness: 0.8,
			restitution: 0.4,
		},
		sphere: { baseSpeed: 1.0 },
		cube: { tipSpeed: 4.0, tipRate: 8.0 },
	},
	[Material.Brick]: {
		base: {
			name: 'brick',
			texLayer: BRICK,
			textureScale: 3,
			density: 1.8,
			hardness: 1.0,
			restitution: 0.2,
		},
		sphere: { baseSpeed: 0.7 },
		cube: { tipSpeed: 5.0, tipRate: 10.0 },
	},
	[Material.DarkMarble]: {
		base: {
			name: 'darkMarble',
			texLayer: DARK_MARBLE,
			textureScale: 6,
			density: 4,
			hardness: 1.2,
			restitution: 0.4,
		},
		sphere: { baseSpeed: 1.0 },
		cube: { tipSpeed: 5.0, tipRate: 10.0 },
	},
};

/**
 * Fetch the sphere config for a material, throwing if the material doesn't
 * declare one. Authoring-time check — surfaces "tried to spawn a marble
 * sphere but marble has no sphere config" loudly rather than silently
 * defaulting. Symmetric with `getCubeMaterial`.
 */
function getSphereMaterial(matId: Material): SphereMaterial {
	const cfg = materials[matId].sphere;
	if (!cfg) {
		throw new Error(
			`Material '${materials[matId].base.name}' has no sphere config — cannot spawn as Sphere`,
		);
	}
	return cfg;
}

function getCubeMaterial(matId: Material): CubeMaterial {
	const cfg = materials[matId].cube;
	if (!cfg) {
		throw new Error(
			`Material '${materials[matId].base.name}' has no cube config — cannot spawn as Cube`,
		);
	}
	return cfg;
}

/**
 * Non-throwing check: does this material declare a config for `shape`? The
 * spawner inherits material from terrain, so a cluster's block might map to a
 * material that doesn't host the spawned shape — skip such clusters rather
 * than crash inside `spawn()`. Sibling to getSphere/getCubeMaterial, which
 * throw because their callers have already committed to spawning.
 */
export function materialSupportsShape(matId: Material, shape: Shape): boolean {
	const mat = materials[matId];
	if (shape === Shape.Sphere) return mat.sphere !== undefined;
	if (shape === Shape.Cube) return mat.cube !== undefined;
	return false;
}

// Inverse of the materials table's `base.texLayer` (which doubles as the
// BlockId a material paints with). Drives spawn material inheritance — an
// enemy born from a cluster of block `id` adopts the matching Material. Built
// once at module load; returns null for blocks no enemy material maps to (AIR,
// or any block without a material entry).
const blockIdToMaterial = new Map<BlockId, Material>();
for (const matId of Object.values(Material)) {
	blockIdToMaterial.set(materials[matId].base.texLayer, matId);
}

export function materialFromBlockId(id: BlockId): Material | null {
	return blockIdToMaterial.get(id) ?? null;
}

// ── Entity ──────────────────────────────────────────────────────────

export interface Entity {
	id: number;
	x: number;
	y: number;
	z: number;
	vx: number;
	vy: number;
	vz: number;
	orientation: Float32Array<ArrayBuffer>;
	grounded: boolean;
	// Sphere-only: any solid contact this tick (floor, wall, ceiling, cube
	// face). Distinct from `grounded` (upward contact only) — `attached`
	// drives the 3D pursuit branch in entity-ai, gates gravity (spheres
	// glue to surfaces), and includes shell-grazing contacts so resting
	// state doesn't oscillate frame-to-frame.
	attached: boolean;
	// Sphere-only: accumulated unit normal from this tick's contacts,
	// summed across all AABB resolutions then normalized. Drives the
	// AI's tangent-plane projection. Garbage when `attached === false`.
	contactNx: number;
	contactNy: number;
	contactNz: number;
	// Sphere-only: real overlap with the player AABB this tick (distinct from
	// `attached`, which lumps in voxel/cube and shell-only contacts). Set in
	// sphere physics, reset each tick; the despawn pass reads it to cut the
	// self-destruct fuse short when a sphere actually reaches the player.
	touchedPlayer: boolean;
	scale: number;
	mass: number;
	restitution: number;
	shape: Shape;
	material: Material;
	role: Role;
	traits: readonly Trait[];
	renderData: EntityRenderData;
	// Non-null only while a Cube is mid-tip. Physics + pair collision skip
	// entities with an active tip; uploadTransform switches to the tip
	// composite transform.
	tip: TipState | null;
	// Seconds until the next AI tip attempt for a Cube. Decrements each
	// frame while idle (not mid-tip). When ≤ 0 AND the cube is grounded,
	// the AI fires a tip and resets to `tipInterval`. Skipped entirely for
	// non-cube shapes (value is irrelevant).
	tipCooldown: number;
	// Seconds per tip animation. `(size / REF_SIZE) / mat.tipSpeed` — linear
	// in size, density-independent, inversely scaled by material tipSpeed.
	// `advanceCubeTip` divides dt by this to progress the tip. Cached at
	// spawn so hot paths don't re-compute. Unused by spheres (set to a
	// sentinel but ignored).
	tipDuration: number;
	// Seconds between AI tip attempts (material-scaled via `tipRate`).
	// Cached at spawn. Unused by spheres.
	tipInterval: number;
	// Skip gravity (debug-only — pin entities in air to watch collisions).
	noGravity: boolean;
	// ── Despawn bookkeeping ──
	// Seconds alive. Drives the lifespan turnover cap.
	age: number;
	// Seconds spent with no path to the player. Resets to 0 any frame the
	// entity can path (sphere: in the flow field; cube: mid-tip). Accumulates
	// otherwise; crossing the threshold despawns the entity. High threshold
	// for now — it absorbs the dumb-pursuit transit of enemies born outside
	// the flow field (see notes/systems/spawning-and-despawning.md).
	noPathTimer: number;
	// Set each frame by the AI: true if the entity has a path to the player.
	// Reset to false at the top of the per-entity tick; the AI raises it.
	hasPath: boolean;
	// Sphere-only: welded in place by a build growth that laid a block inside
	// it. Affects movement and nothing else — it skips pursuit, so `hasPath`
	// never rises and the despawn pass runs it to its ordinary detonation.
	trapped: boolean;
	// Age at the weld. The one-shot blue flash reads `age - trappedAt`, so it
	// needs no clock of its own. Meaningless unless `trapped`.
	trappedAt: number;
	// Non-null while a sphere runs its self-destruct sequence (see DeathState).
	// Drives the red death overlay and suppresses re-despawn while it plays.
	death: DeathState | null;
	// Cube + Role.Crush: non-null once the cube commits to its payload (perched
	// above the player). Drives the telegraph → carve → plummet sequence and,
	// later, the red beam render. See CrushState and notes/systems/cube-enemy.md.
	crush: CrushState | null;
}

/** Why an entity was removed — marks the despawn cause (for future death FX). */
export type DespawnReason = 'noPath' | 'expired' | 'proximity';

/**
 * Sphere self-destruct sequence. Non-null = mid-death: the sphere keeps
 * running AI + physics (still chasing, glowing red) while `elapsed` climbs to
 * `duration`, then `killEntity` detonates it. Mirrors the `tip` "in-progress"
 * pattern — the update loop branches on it. Sphere-only for now; cubes die
 * instantly.
 */
export interface DeathState {
	elapsed: number;
	duration: number;
}

/**
 * Crush payload sequence (Cube + Role.Crush). Non-null once the cube perches
 * above the player and commits. Two phases:
 *   - `telegraph`: cube frozen, red beam marks the locked column; `elapsed`
 *     climbs to the hold duration. This window is the player's dodge.
 *   - `plummet`: column carved, cube drops the shaft; `done` when it bottoms
 *     out, at which point the despawn pass reaps it.
 * The column (block coords) is locked at telegraph start so the carve matches
 * exactly what the beam advertised — dodging the marked lane is the counterplay.
 */
export interface CrushState {
	phase: 'telegraph' | 'plummet';
	elapsed: number;
	done: boolean;
	bx0: number; // footprint min-corner X (block coords)
	bz0: number; // footprint min-corner Z
	n: number; // footprint edge, blocks (= cube width)
	byHigh: number; // top shaft block — the cell directly under the cube
	byLow: number; // bottom shaft block
	floorY: number; // world Y where the plummet ends (byLow · blockSize)
}

/** Block-coord bbox remesh notify (inclusive). Matches main.ts onRegionChanged. */
type RegionChangedFn = (
	minBX: number,
	minBY: number,
	minBZ: number,
	maxBX: number,
	maxBY: number,
	maxBZ: number,
) => void;

export interface SpawnConfig {
	shape: Shape;
	material: Material;
	role: Role;
	traits?: readonly Trait[];
	x: number;
	y: number;
	z: number;
	size: number;
	vx?: number;
	vy?: number;
	vz?: number;
	noGravity?: boolean;
}

// ── Mesh cache ──────────────────────────────────────────────────────

interface CachedMesh {
	vertices: Float32Array<ArrayBuffer>;
	vertexCount: number;
}

// ── Despawn tuning ──────────────────────────────────────────────────
//
// Thresholds the despawn pass reads. NoPath is deliberately high: it must
// exceed the worst-case transit of an enemy born in the outer spawn ring
// (past the flow field) dumb-walking inward, or arrivals die en route. Drop
// it once pathing range improves. See notes/systems/spawning-and-despawning.md.
const DESPAWN_NOPATH_SECONDS = 10;
const DESPAWN_LIFESPAN_SECONDS = 60;

// Sphere self-destruct animation. Duration scales linearly with size: a
// reference-size sphere takes the base time, a double-size sphere takes
// double. SPHERE_DEATH_BASE_SECONDS is the knob to fiddle. During the
// sequence the sphere keeps chasing while a red overlay ramps 0 → TINT_MAX;
// at the end it detonates (killEntity).
const SPHERE_DEATH_REF_SIZE = 5;
const SPHERE_DEATH_BASE_SECONDS = 1;
const SPHERE_DEATH_TINT_MAX = 0.8;
const SPHERE_DEATH_TINT_R = 0.7;
const SPHERE_DEATH_TINT_G = 0.08;
const SPHERE_DEATH_TINT_B = 0.08;

// Weld cue: a cold blue flash fired once, at the moment a sphere is caught.
// One-shot rather than a held tint — the confirmation is the event, and a
// sphere that stays lit competes with the red death ramp that follows it.
const TRAPPED_TINT_R = 0.53;
const TRAPPED_TINT_G = 0.81;
const TRAPPED_TINT_B = 0.92;
const TRAPPED_PULSE_SECONDS = 0.8;
const TRAPPED_PULSE_ATTACK_SECONDS = 0.18;
const TRAPPED_PULSE_START = 0.25;
const TRAPPED_PULSE_PEAK = 0.65;

/**
 * Weld flash envelope: opens mid-strength, eases to peak, then a cosine fall
 * that settles on zero rather than clipping off. Returns 0 once spent, so the
 * sphere sits untinted for the rest of its hold.
 */
function trappedPulseTint(elapsed: number): number {
	if (elapsed >= TRAPPED_PULSE_SECONDS) return 0;
	if (elapsed < TRAPPED_PULSE_ATTACK_SECONDS) {
		const u = elapsed / TRAPPED_PULSE_ATTACK_SECONDS;
		const eased = 1 - (1 - u) * (1 - u);
		return (
			TRAPPED_PULSE_START +
			(TRAPPED_PULSE_PEAK - TRAPPED_PULSE_START) * eased
		);
	}
	const u =
		(elapsed - TRAPPED_PULSE_ATTACK_SECONDS) /
		(TRAPPED_PULSE_SECONDS - TRAPPED_PULSE_ATTACK_SECONDS);
	return TRAPPED_PULSE_PEAK * 0.5 * (1 + Math.cos(Math.PI * u));
}

// Breacher identity cue: a restrained orange wash whose slow pulse remains
// readable without pretending to be final fire/particle art.
const BREACHER_TINT_R = 0.95;
const BREACHER_TINT_G = 0.32;
const BREACHER_TINT_B = 0.03;
const BREACHER_TINT_MIN = 0.18;
const BREACHER_TINT_RANGE = 0.08;
const BREACHER_TINT_HZ = 1.25;

// Blast-bubble radius (blocks) around the player: an enemy sphere arms its
// self-destruct when it overlaps this bubble.
const SPHERE_DEATH_PROXIMITY_BLOCKS = 5;

// Fuse a sphere detonates within once it physically touches the player
const SPHERE_CONTACT_FUSE_SECONDS = 0.1;

function sphereDeathDuration(size: number): number {
	return (SPHERE_DEATH_BASE_SECONDS * size) / SPHERE_DEATH_REF_SIZE;
}

function sphereDeathTint(death: DeathState): number {
	const progress = Math.min(1, death.elapsed / death.duration);
	const t = Math.min(death.elapsed, death.duration);
	const hzSpan = 3.0 - 1.5;
	const cycles = 1.5 * t + (hzSpan * t * t) / (2 * death.duration);
	const wobble = 0.25 * Math.sin(2 * Math.PI * cycles);
	return Math.max(
		0,
		Math.min(
			SPHERE_DEATH_TINT_MAX,
			SPHERE_DEATH_TINT_MAX * progress + wobble,
		),
	);
}

// Crater radius as a multiple of the sphere's own radius (world units).
const SPHERE_CARVE_RADIUS_FACTOR = 3.5;

// Blast knockback (mechanism in knockbackPlayer). Reach scales with sphere size.
// Impulse is the peak kick, in the same units as the player's jump / cube-fling speeds.
// Up-bias leans the kick skyward. Impulse peak is size-invariant (big spheres reach
// further, not harder); the BP penalty alone scales with size, against this reference.
const SPHERE_BLAST_RADIUS_FACTOR = 4.5;
const SPHERE_BLAST_IMPULSE = 35;
const SPHERE_BLAST_UP_BIAS = 0.5;
const SPHERE_BLAST_REFERENCE_SCALE = 10;
// BP lost on a dead-on hit from a modal-size sphere. Scaled by sphere size at
// the call site, so a bigger blast exceeds it — an anchor, not a cap.
const SPHERE_BP_PENALTY = 200;

// ── Crush payload tuning ──
// The perched cube holds a red telegraph for this long, then carves the column
// and plummets down it. The hold is the player's window to leave the lane.
const CRUSH_TELEGRAPH_SECONDS = 1;
// Shaft depth (blocks) carved straight down from under the cube. A deep fixed
// shaft reads the same as "to the void" for now; coupling it to the actual
// rising-void floor is a clean follow-up.
const CRUSH_CARVE_DEPTH_BLOCKS = 96;
// Plummet speed down the carved shaft (world units/sec). The carve already
// emptied the shaft, so this is a pure drama knob — no per-block break cost.
const CRUSH_PLUMMET_SPEED = 600;
// BP docked per block of cube width when the player is caught in the column.
const CRUSH_BP_PER_BLOCK = 10;
// Telegraph beam tint opacity and heat-shimmer strength (refraction offset,
// fraction of screen height) both ramp from MIN to MAX across the hold — the
// column "heats up" so the carve reads as imminent.
const CRUSH_BEAM_ALPHA_MIN = 0.0;
const CRUSH_BEAM_ALPHA_MAX = 0.1;
const CRUSH_BEAM_SHIMMER_MIN = 0.004;
const CRUSH_BEAM_SHIMMER_MAX = 0.015;
// The carve flashes the column white-hot, then it cools down the heat-color
// scale to nothing over this long. Must finish before the plummet bottoms
// out — the cube is reaped then, taking its beam with it.
const CRUSH_FLASH_SECONDS = 0.4;
// Peak brightness of the flash's added light at a full-width crossing.
const CRUSH_FLASH_INTENSITY = 0.9;

// Flow-field rebuild cadence. Movement and terrain edits only mark the shared
// field dirty; while dirty, entities keep reading the last valid field until
// this interval elapses.
const FLOW_FIELD_REBUILD_INTERVAL_SECONDS = 0.25;

// ── EntityManager ───────────────────────────────────────────────────

export class EntityManager {
	private entities: Entity[] = [];
	private nextId = 0;
	private renderer: EntityRenderer;
	private device: GPUDevice;
	private world: World;
	private meshCache = new Map<Shape, CachedMesh>();
	// One shared flow field — all spheres pursue the same player and read
	// the same distance grid. Dirtied by player-cell changes and terrain
	// mutations, then rebuilt on a fixed cadence to bound main-thread spikes.
	private flowField = new FlowField();
	private flowFieldDirty = false;
	private flowFieldRebuildTimer = 0;
	/** Shafts still glowing from a carve. Advanced here, drawn by the terrain shader. */
	readonly heatScars = new HeatScars();

	constructor(renderer: EntityRenderer, device: GPUDevice, world: World) {
		this.renderer = renderer;
		this.device = device;
		this.world = world;
	}

	/**
	 * Mark the flow field stale. Call after any world mutation (block
	 * place/break, scaffold, auto-climb). Cheap; existing AI keeps using the
	 * last valid field until the rebuild cadence allows a refresh.
	 */
	invalidateFlowField(): void {
		this.markFlowFieldDirty();
	}

	private markFlowFieldDirty(): void {
		this.flowFieldDirty = true;
	}

	/** Number of live entities — the spawner's population gauge against its cap. */
	get activeCount(): number {
		return this.entities.length;
	}

	spawn(config: SpawnConfig): number {
		// Normalize once at spawn so hot-path trait checks stay simple.
		const traits: Trait[] = [...new Set(config.traits ?? [])];
		const unsupportedTrait = traits.find(
			(trait) => !traitSupportsShape(trait, config.shape),
		);
		if (unsupportedTrait !== undefined) {
			throw new Error(
				`Trait ${String(unsupportedTrait)} is not valid for shape ${String(config.shape)}`,
			);
		}

		// Cubes must span a whole number of voxels. Keeps Phase 4 navigation
		// (tip destinations, scaffold footprints) grid-aligned — no fractional
		// cell reasoning. Throws at authoring time so the constraint can't
		// silently drift into the codebase.
		if (config.shape === Shape.Cube) {
			const edge = 2 * config.size;
			const ratio = edge / this.world.blockSize;
			if (Math.abs(ratio - Math.round(ratio)) > 1e-6) {
				throw new Error(
					`Cube size must produce a whole-voxel edge: got size=${String(config.size)} (edge=${String(edge)}) with blockSize=${String(this.world.blockSize)}`,
				);
			}
		}

		let mesh = this.meshCache.get(config.shape);
		if (!mesh) {
			mesh = this.generateMesh(config.shape);
			this.meshCache.set(config.shape, mesh);
		}

		const mat = materials[config.material];
		const matBase = mat.base;

		// Validate per-shape config exists up-front. Throws here rather than
		// failing later inside a physics tick, so authoring errors surface
		// at spawn time with a clear message.
		if (config.shape === Shape.Sphere) getSphereMaterial(config.material);
		if (config.shape === Shape.Cube) getCubeMaterial(config.material);

		// texScale converts entity-mesh UV to sampled UV. Shape-specific
		// because mesh UVs are parameterized differently per shape.
		//
		// Reference density (blocks): the greedy mesher emits UV in
		// block-index units divided by textureScale, so one block face
		// spans 1/textureScale UV — i.e. one texture wrap per
		// (textureScale × blockSize) world units. For marble that's
		// 1 wrap per 60 world units (textureScale=6, blockSize=10).
		//
		//   Cube — face UV spans -1..+1 in unit-cube space; world face
		//     width is 2·size. `size/(textureScale·10)` gives sampled UV
		//     spanning 2·size/(textureScale·10) per face, which equals
		//     2·size/60 = size/30 wraps for marble — matches block
		//     density. Uses the same formula as sphere because both
		//     need the implicit /blockSize that the mesher's
		//     block-index UV scheme bakes in.
		//
		//   Sphere — spherical UV wraps 0..1 once around the equator;
		//     world circumference is 2π·size. `size/10` gives ~1 wrap
		//     per equator at size=10, landing near block density
		//     (~63 vs 60 world units per wrap) by happy coincidence
		//     of blockSize=10. Intentionally drops textureScale so all
		//     sphere materials share the same UV density — the bug-
		//     induced uniform look you tuned to. Add a /textureScale
		//     here later if material-aware sphere density is wanted.
		const texScale =
			config.shape === Shape.Cube
				? config.size / (matBase.textureScale * 10)
				: config.size / 10;
		const renderData = createEntityRenderData(
			this.device,
			this.renderer,
			mesh.vertices,
			mesh.vertexCount,
			matBase.texLayer,
			texScale,
		);

		const id = this.nextId++;
		const mass = computeMass(matBase.density, config.size);

		// Cube-only tip timing — cached per-entity so hot paths don't re-look
		// up material values. Sphere instances skip this entirely; the fields
		// stay required on Entity but get sentinel zeros (never read for
		// non-cubes). See cube-physics.ts / cube-ai.ts for usage.
		//
		// tipDuration scales LINEARLY with size, independent of density,
		// and divides by the material's tipSpeed. tipSpeed reads as
		// "tips per second at reference size" — at size=MASS_REFERENCE_SIZE,
		// tipDuration is exactly `1/tipSpeed` seconds. A 2× larger cube
		// takes 2× as long per tip (and covers 2× the world distance),
		// so net world-space speed stays roughly constant across sizes —
		// small and large cubes feel about as threatening, differing
		// mostly in stride length. Density is intentionally omitted from
		// the animation timing — it still drives `mass` (and therefore
		// bounce physics), but physically tip period depends on geometry,
		// not inertia, so a dense cube and a light cube of the same size
		// rotate at the same visual rate.
		let tipDuration = 0;
		let tipInterval = 0;
		let tipCooldown = 0;
		if (config.shape === Shape.Cube) {
			const cubeMat = getCubeMaterial(config.material);
			tipDuration = config.size / MASS_REFERENCE_SIZE / cubeMat.tipSpeed;
			tipInterval = 1 / cubeMat.tipRate;
			// Random phase so groups of cubes don't fire in lockstep.
			tipCooldown = Math.random() * tipInterval;
		}

		this.entities.push({
			id,
			x: config.x,
			y: config.y,
			z: config.z,
			vx: config.vx ?? 0,
			vy: config.vy ?? 0,
			vz: config.vz ?? 0,
			orientation: mat4.identity(),
			grounded: false,
			attached: false,
			contactNx: 0,
			contactNy: 0,
			contactNz: 0,
			touchedPlayer: false,
			scale: config.size,
			mass,
			restitution: matBase.restitution,
			shape: config.shape,
			material: config.material,
			role: config.role,
			traits,
			renderData,
			tip: null,
			tipCooldown,
			tipDuration,
			tipInterval,
			noGravity: config.noGravity ?? false,
			age: 0,
			noPathTimer: 0,
			hasPath: false,
			trapped: false,
			trappedAt: 0,
			death: null,
			crush: null,
		});

		// Initial upload with zero offset — next update() will apply proper wrap
		this.uploadTransform(this.entities[this.entities.length - 1], 0, 0);
		return id;
	}

	/** Per-frame update: step physics for each entity, then upload transforms. */
	update(
		dt: number,
		player: PlayerContext,
		onRegionChanged: (
			minBX: number,
			minBY: number,
			minBZ: number,
			maxBX: number,
			maxBY: number,
			maxBZ: number,
		) => void,
	): void {
		this.heatScars.update(dt);

		const {
			pos: playerPos,
			vel: playerVel,
			halfWidth: playerHalfWidth,
			height: playerHeight,
		} = player;
		const ww = this.world.widthChunks * CHUNK_SIZE * this.world.blockSize;
		const hw = ww / 2;
		const blockSize = this.world.blockSize;
		const px = playerPos[0] ?? 0;
		const py = playerPos[1] ?? 0;
		const pz = playerPos[2] ?? 0;

		// Refresh the flow field on a bounded cadence. Player-cell changes,
		// terrain invalidation, and max sphere reach changes all collapse into
		// a generic dirty bit; spheres keep using the last valid field while
		// dirty. Eye-position cell is the BFS source (player feet aren't
		// available here), which reads as "spheres climb toward you" rather
		// than "they crawl at your ankles."
		//
		// maxReach drives the near-surface dilation in FlowField — must be
		// at least 1 (so BFS can wrap convex edges) and at least
		// ceil(largestSphereRadius / blockSize) so big spheres' center cells
		// land inside the dilated band.
		const playerBX = Math.floor(px / blockSize);
		const playerBY = Math.floor(py / blockSize);
		const playerBZ = Math.floor(pz / blockSize);
		let maxReach = 1;
		for (const e of this.entities) {
			if (e.shape !== Shape.Sphere) continue;
			const reach = Math.ceil(e.scale / blockSize);
			if (reach > maxReach) maxReach = reach;
		}
		if (
			this.flowField.needsUpdate(playerBX, playerBY, playerBZ, maxReach)
		) {
			this.markFlowFieldDirty();
		}
		this.flowFieldRebuildTimer += dt;
		if (
			!this.flowField.isReady ||
			(this.flowFieldDirty &&
				this.flowFieldRebuildTimer >=
					FLOW_FIELD_REBUILD_INTERVAL_SECONDS)
		) {
			this.flowField.update(
				this.world,
				playerBX,
				playerBY,
				playerBZ,
				maxReach,
			);
			this.flowFieldDirty = false;
			this.flowFieldRebuildTimer = 0;
		}

		// Pass 1 — per-entity AI + solo physics, dispatched by shape.
		// Spheres run AI + sphere physics (gravity, voxel/player contact).
		// Cubes either advance an active tip (gravity suspended, position
		// already snapped to destination) or run cube physics. Mid-tip cubes
		// are intentionally inert — no AI, no gravity, no voxel collision —
		// the tip finishes and normal physics resumes next frame.
		for (const entity of this.entities) {
			// Despawn signal: the AI raises this when it confirms a path to the
			// player. Default false so an entity with no path accrues no-path
			// time toward despawn.
			entity.hasPath = false;
			if (entity.shape === Shape.Sphere) {
				// Welded spheres skip pursuit only — leaving `hasPath` false
				// is what arms the countdown. Physics still runs; it freezes
				// them itself, and still reports player contact.
				if (!entity.trapped) {
					const sphereMat = getSphereMaterial(entity.material);
					entityAITick(
						entity,
						playerPos,
						sphereMat.baseSpeed,
						entity.mass,
						ww,
						blockSize,
						this.flowField,
						dt,
					);
				}
				entityPhysicsTick(
					entity,
					this.world,
					playerPos,
					playerHalfWidth,
					playerHeight,
					dt,
				);
			} else if (entity.shape === Shape.Cube) {
				// AI-then-physics ordering mirrors the sphere branch above:
				// the AI decides whether to start a tip (or commit to a crush)
				// this frame; we then route through the matching advance.
				// A committed crush suppresses the AI entirely — the cube no
				// longer paths, it just runs its payload to completion.
				if (entity.crush === null) {
					cubeAITick(
						entity,
						playerPos,
						ww,
						blockSize,
						dt,
						(e, dir) => this.tryTipCube(e, dir, onRegionChanged),
						(e) => {
							this.beginCrush(e);
						},
					);
				}
				if (entity.crush !== null) {
					// Committed: telegraph → carve → plummet. Path-stable so the
					// no-path despawn never fires mid-sequence.
					entity.hasPath = true;
					this.advanceCrush(entity, dt, player, ww, onRegionChanged);
				} else if (entity.tip !== null) {
					// Mid-tip = actively translating toward the player, so it
					// has a path (covers both a freshly-started and an ongoing
					// tip). A grounded cube whose tip attempts keep failing
					// stays false and accrues no-path time.
					entity.hasPath = true;
					advanceCubeTip(entity, dt);
				} else {
					entityCubePhysicsTick(entity, this.world, dt);
				}
			}
		}

		// Pass 2 — pair resolution. O(n²) iteration; fine at small n.
		// Splitting this out of Pass 1 means each pair sees finalized
		// post-integration positions on both sides. Cubes are treated as
		// infinite mass vs spheres (sphere bounces, cube doesn't budge),
		// matching the "cubes are platforms" design. Tipping cubes route
		// through `getCubeOBB` so the actual oriented box is collidable
		// during the arc, not just the destination ghost — no AABB-of-OBB
		// stickiness at peak rotation.
		for (let i = 0; i < this.entities.length; i++) {
			const a = this.entities[i];
			for (let j = i + 1; j < this.entities.length; j++) {
				const b = this.entities[j];
				if (a.shape === Shape.Sphere && b.shape === Shape.Sphere) {
					resolveSpherePair(a, b, ww);
				} else if (a.shape === Shape.Sphere && b.shape === Shape.Cube) {
					if (b.crush === null) resolveSphereVsCube(a, b, ww); // crushing cube is ghostly
				} else if (a.shape === Shape.Cube && b.shape === Shape.Sphere) {
					if (a.crush === null) resolveSphereVsCube(b, a, ww);
				}
				// TODO(phase 2+): cube-vs-cube depenetration. At spawn cubes
				// are authored apart and no dynamics currently push them into
				// each other, so this pair is intentionally a no-op. Revisit
				// once sphere impulses can shove cubes or tipping lands.
			}
		}

		// Pass 2.5 — player vs cubes. Player is depenetrated against the
		// cube's true OBB (full AABB-vs-OBB SAT). Tipping cubes also fling
		// the player along their horizontal arc direction; static cubes
		// leave velocity alone. Sphere-vs-player handled inside sphere
		// physics (Pass 1).
		for (const entity of this.entities) {
			if (entity.shape !== Shape.Cube || entity.crush !== null) continue; // crush is ghostly
			resolvePlayerVsCube(
				playerPos,
				playerVel,
				playerHalfWidth,
				playerHeight,
				entity,
				ww,
			);
		}

		// Pass 2.75 — despawn. Age + no-path bookkeeping for every entity,
		// then the ordered condition list (first match wins). Mid-tip cubes
		// update their timers but are never killed mid-arc (not grid-aligned —
		// petrify would misplace them); they regain eligibility once idle.
		// Iterate backwards so in-place removal is safe.
		for (let i = this.entities.length - 1; i >= 0; i--) {
			const entity = this.entities[i];
			entity.age += dt;
			entity.noPathTimer = entity.hasPath ? 0 : entity.noPathTimer + dt;

			// Already self-destructing (spheres only): advance the clock and
			// detonate + remove on completion. AI/physics keep running in their
			// passes — only the despawn re-check is suppressed here. Touching
			// the player mid-countdown cuts the fuse to the contact window
			// (monotonic — never lengthens).
			if (entity.death !== null) {
				if (entity.touchedPlayer) {
					const cut =
						entity.death.elapsed + SPHERE_CONTACT_FUSE_SECONDS;
					if (cut < entity.death.duration)
						entity.death.duration = cut;
				}
				entity.death.elapsed += dt;
				if (entity.death.elapsed >= entity.death.duration) {
					this.killEntity(entity, player, ww, onRegionChanged);
					destroyEntityRenderData(entity.renderData);
					this.entities.splice(i, 1);
				}
				continue;
			}

			if (entity.tip !== null) continue;

			// Crushing cube runs its own sequence (Pass 1); reaped here only
			// once the plummet bottoms out. No petrify — it fell to the void.
			if (entity.crush !== null) {
				if (!entity.crush.done) continue;
				destroyEntityRenderData(entity.renderData);
				this.entities.splice(i, 1);
				continue;
			}

			let reason: DespawnReason | null = null;
			if (
				entity.shape === Shape.Sphere &&
				this.withinBlastBubble(entity, px, py, pz, ww, hw, blockSize)
			) {
				reason = 'proximity';
			} else if (entity.noPathTimer > DESPAWN_NOPATH_SECONDS) {
				reason = 'noPath';
			} else if (entity.age > DESPAWN_LIFESPAN_SECONDS) {
				reason = 'expired';
			}
			if (reason === null) continue;

			// Spheres begin a telegraphed death (red ramp, then detonate);
			// the carve fires when the sequence completes. Other shapes die
			// instantly — telegraphed death is sphere-only for now. A sphere
			// already touching the player on arm gets the short contact fuse.
			if (entity.shape === Shape.Sphere) {
				entity.death = {
					elapsed: 0,
					duration: entity.touchedPlayer
						? SPHERE_CONTACT_FUSE_SECONDS
						: sphereDeathDuration(entity.scale),
				};
				continue;
			}

			this.killEntity(entity, player, ww, onRegionChanged);
			destroyEntityRenderData(entity.renderData);
			this.entities.splice(i, 1);
		}

		// Pass 3 — render-time wrap offset + transform upload.
		// Render-time wrap: if the entity is on the "wrong side" of the
		// wrapping world relative to the player, offset it to appear at
		// the closer wrap. Matches the per-chunk wrap offset trick.
		for (const entity of this.entities) {
			const dx = entity.x - px;
			const dz = entity.z - pz;
			const offsetX = dx > hw ? -ww : dx < -hw ? ww : 0;
			const offsetZ = dz > hw ? -ww : dz < -hw ? ww : 0;
			this.uploadTransform(entity, offsetX, offsetZ);
		}
	}

	/**
	 * Gameplay-level tip. Before delegating to the low-level `startCubeTip`
	 * physics primitive, fills in any missing ground beneath the destination
	 * with an N³ sub-cube of the cube's own material (dark-marble cubes place
	 * dark-marble blocks, etc.). This is the entry point AI and debug tools
	 * should call — `startCubeTip` alone only checks for ground, it can't
	 * create it.
	 *
	 * Scaffold policy — same formula handles horizontal walks AND climbs:
	 *   - Destination AABB must be fully air unless the cube is a Breacher.
	 *     Breachers clear solid destination cells and, on climbs, the overhead
	 *     volume swept at the midpoint of the 180-degree rotation.
	 *   - N³ region directly beneath the destination: any air cells become
	 *     the cube's material. Cells already solid are left alone — we never
	 *     overwrite existing terrain. For horizontal tips, this region is
	 *     "the ground" below destination (fills pits). For climbs (dy=1),
	 *     it's the wall between source and destination (completes or creates
	 *     the wall the cube tips onto).
	 *   - If any scaffold cell would overlap an entity, stall. Prevents the
	 *     cube from crushing spheres (or future entities) to build ground.
	 *   - Full N³ scaffold even when geometrically less is needed —
	 *     simplification per the Phase 4 spec. Deep pits and tall walls get
	 *     fully filled.
	 *
	 * Returns true if the tip started (carve/scaffold work may be empty).
	 * Returns false and console.warns on any blocker.
	 *
	 * `onRegionChanged` fires once for the combined destination/scaffold bbox
	 * if any blocks changed. One call regardless of N³ keeps remesh work
	 * deduplicated. It fires before the tip starts so the first animation frame
	 * already sees the committed terrain.
	 */
	tryTipCube(
		entity: Entity,
		direction: [number, number, number],
		onRegionChanged: (
			minBX: number,
			minBY: number,
			minBZ: number,
			maxBX: number,
			maxBY: number,
			maxBZ: number,
		) => void,
	): boolean {
		if (entity.shape !== Shape.Cube) return false;
		if (entity.tip !== null) return false;

		const [dx, dy, dz] = direction;
		const blockSize = this.world.blockSize;
		const s = entity.scale;
		const edge = 2 * s;
		const nVox = Math.round(edge / blockSize);
		const isBreacher = entity.traits.includes(Trait.Breacher);

		const destX = entity.x + dx * edge;
		const destY = entity.y + dy * edge;
		const destZ = entity.z + dz * edge;
		const dMinBX = Math.floor((destX - s) / blockSize);
		const dMinBY = Math.floor((destY - s) / blockSize);
		const dMinBZ = Math.floor((destZ - s) / blockSize);

		// Ordinary cubes require air. Breachers treat solid destination cells
		// as carve work, so the greedy scorer can route straight through terrain.
		const carveCells: [number, number, number][] = [];
		for (let ix = 0; ix < nVox; ix++) {
			for (let iy = 0; iy < nVox; iy++) {
				for (let iz = 0; iz < nVox; iz++) {
					const bx = dMinBX + ix;
					const by = dMinBY + iy;
					const bz = dMinBZ + iz;
					if (this.world.isSolid(bx, by, bz)) {
						if (isBreacher) {
							carveCells.push([bx, by, bz]);
							continue;
						}
						console.warn(
							`cube tip blocked: destination cell (${String(bx)}, ${String(by)}, ${String(bz)}) is solid`,
						);
						return false;
					}
				}
			}
		}

		// Collect scaffold work: cells in the N³ directly below destination
		// A climb's 180-degree handspring is centered directly above the source
		// cube at its midpoint. Clear that second N³ volume so a Breacher cannot
		// visually sweep through a ceiling while boring up a staircase.
		if (isBreacher && dy === 1) {
			const sourceMinBX = Math.floor((entity.x - s) / blockSize);
			const sourceMinBZ = Math.floor((entity.z - s) / blockSize);
			for (let ix = 0; ix < nVox; ix++) {
				for (let iy = 0; iy < nVox; iy++) {
					for (let iz = 0; iz < nVox; iz++) {
						const bx = sourceMinBX + ix;
						const by = dMinBY + iy;
						const bz = sourceMinBZ + iz;
						if (this.world.isSolid(bx, by, bz)) {
							carveCells.push([bx, by, bz]);
						}
					}
				}
			}
		}

		// that are currently air. Two-phase commit — we validate everything
		// first (no entity overlaps), then mutate + remesh together. If any
		// cell fails the entity check, nothing is placed.
		//
		// iy ∈ [1, nVox]: iy=1 is the layer immediately under destination
		// (same layer startCubeTip's ground check reads), iy=nVox is the
		// deepest layer of the N³ scaffold cube.
		const scaffoldCells: [number, number, number][] = [];
		for (let ix = 0; ix < nVox; ix++) {
			for (let iy = 1; iy <= nVox; iy++) {
				for (let iz = 0; iz < nVox; iz++) {
					const bx = dMinBX + ix;
					const by = dMinBY - iy;
					const bz = dMinBZ + iz;
					if (this.world.isSolid(bx, by, bz)) continue;
					if (this.blockIntersectsSphere(bx, by, bz)) {
						console.warn(
							`cube tip blocked: entity in scaffold cell (${String(bx)}, ${String(by)}, ${String(bz)})`,
						);
						return false;
					}
					scaffoldCells.push([bx, by, bz]);
				}
			}
		}

		// Commit phase — mutate world, then a single region notify covering
		// the full changed bbox. Use the cube's own material for placed
		// blocks (marble cube → MARBLE, brick → BRICK, dark-marble →
		// DARK_MARBLE) so scaffolded terrain reads as the cube's trail.
		const blockId = materials[entity.material].base.texLayer;
		for (const [bx, by, bz] of carveCells) {
			this.world.setBlock(bx, by, bz, AIR);
		}
		for (const [bx, by, bz] of scaffoldCells) {
			this.world.setBlock(bx, by, bz, blockId);
		}
		const changedCells = [...carveCells, ...scaffoldCells];
		if (changedCells.length > 0) {
			let minBX = Infinity;
			let minBY = Infinity;
			let minBZ = Infinity;
			let maxBX = -Infinity;
			let maxBY = -Infinity;
			let maxBZ = -Infinity;
			for (const [bx, by, bz] of changedCells) {
				minBX = Math.min(minBX, bx);
				minBY = Math.min(minBY, by);
				minBZ = Math.min(minBZ, bz);
				maxBX = Math.max(maxBX, bx);
				maxBY = Math.max(maxBY, by);
				maxBZ = Math.max(maxBZ, bz);
			}
			onRegionChanged(minBX, minBY, minBZ, maxBX, maxBY, maxBZ);
			this.markFlowFieldDirty();
		}

		// startCubeTip re-checks destination + ground after the commit. If an
		// unexpected check fails, it returns false and warns; the carve/scaffold
		// mutations remain as an inert terrain edit rather than leaving partial
		// bookkeeping behind.
		return startCubeTip(entity, this.world, direction);
	}

	draw(pass: GPURenderPassEncoder, sampleCount: number, xray = false): void {
		drawEntities(
			pass,
			this.renderer,
			this.entities.map((e) => e.renderData),
			sampleCount,
			xray,
		);
	}

	/**
	 * Telegraph columns to render this frame — one per crushing cube in its
	 * telegraph or the post-carve flash. Geometry comes straight from the locked
	 * `CrushState` column, placed at the wrap image nearest the camera. The red
	 * tint and shimmer ramp with telegraph progress so the lane heats up; the
	 * carve flashes it white-hot and it cools to nothing.
	 */
	collectCrushBeams(cameraX: number, cameraZ: number): CrushBeam[] {
		const ww = this.world.widthChunks * CHUNK_SIZE * this.world.blockSize;
		const beams: CrushBeam[] = [];
		for (const e of this.entities) {
			const crush = e.crush;
			if (crush === null) continue;
			const telegraph = crush.phase === 'telegraph';
			let color: CrushBeam['color'];
			let shimmer: number;
			if (telegraph) {
				const progress = Math.min(
					1,
					crush.elapsed / CRUSH_TELEGRAPH_SECONDS,
				);
				const alpha =
					CRUSH_BEAM_ALPHA_MIN +
					(CRUSH_BEAM_ALPHA_MAX - CRUSH_BEAM_ALPHA_MIN) * progress;
				color = [1.0, 0.12, 0.12, alpha];
				shimmer =
					CRUSH_BEAM_SHIMMER_MIN +
					(CRUSH_BEAM_SHIMMER_MAX - CRUSH_BEAM_SHIMMER_MIN) *
						progress;
			} else {
				const cooled = crush.elapsed / CRUSH_FLASH_SECONDS;
				if (cooled >= 1) continue;
				// Squared so the white-hot peak is brief and the red tail
				// lingers. Brightness falls with heat too — hot things dim
				// fast as they cool.
				const heat = (1 - cooled) ** 2;
				const [r, g, b] = heatColor(heat);
				color = [r, g, b, CRUSH_FLASH_INTENSITY * heat];
				shimmer = CRUSH_BEAM_SHIMMER_MAX * (1 - cooled);
			}
			const shaft = this.crushShaft(crush);
			beams.push({
				...shaft,
				centerX: nearestWrapImage(shaft.centerX, cameraX, ww),
				centerZ: nearestWrapImage(shaft.centerZ, cameraZ, ww),
				shimmer,
				// The carve resets `elapsed`; offset so the noise doesn't jump.
				time: telegraph
					? crush.elapsed
					: CRUSH_TELEGRAPH_SECONDS + crush.elapsed,
				color,
				additive: telegraph ? 0 : 1,
			});
		}
		return beams;
	}

	/**
	 * True if the enemy sphere overlaps the player's blast bubble — a sphere of
	 * SPHERE_DEATH_PROXIMITY_BLOCKS around the player.
	 * Wrap-aware horizontal delta; squared compare avoids a sqrt.
	 */
	private withinBlastBubble(
		entity: Entity,
		px: number,
		py: number,
		pz: number,
		ww: number,
		hw: number,
		blockSize: number,
	): boolean {
		let dx = entity.x - px;
		const dy = entity.y - py;
		let dz = entity.z - pz;
		if (dx > hw) dx -= ww;
		else if (dx < -hw) dx += ww;
		if (dz > hw) dz -= ww;
		else if (dz < -hw) dz += ww;
		const r = SPHERE_DEATH_PROXIMITY_BLOCKS * blockSize + entity.scale;
		return dx * dx + dy * dy + dz * dz < r * r;
	}

	/**
	 * Whether a block at `(bx, by, bz)` would overlap a sphere. Cubes are not
	 * tested — nothing yet needs them to obstruct.
	 */
	blockIntersectsSphere(bx: number, by: number, bz: number): boolean {
		return this.sphereAtBlock(bx, by, bz) !== null;
	}

	/**
	 * The sphere a block at `(bx, by, bz)` would overlap, or null — welders need
	 * which sphere, not just whether. Wrap-aware: tests the nearest copy.
	 */
	sphereAtBlock(bx: number, by: number, bz: number): Entity | null {
		const blockSize = this.world.blockSize;
		const ww = this.world.widthChunks * CHUNK_SIZE * blockSize;
		const hw = ww / 2;

		const rawMinX = bx * blockSize;
		const rawMinZ = bz * blockSize;
		const boxMinY = by * blockSize;
		const boxMaxY = boxMinY + blockSize;
		const halfBlock = blockSize / 2;

		for (const entity of this.entities) {
			if (entity.shape !== Shape.Sphere) continue;

			// Shift the block to the wrapped copy closest to this entity
			let boxMinX = rawMinX;
			let boxMinZ = rawMinZ;
			const dxRaw = entity.x - (rawMinX + halfBlock);
			const dzRaw = entity.z - (rawMinZ + halfBlock);
			if (dxRaw > hw) boxMinX += ww;
			else if (dxRaw < -hw) boxMinX -= ww;
			if (dzRaw > hw) boxMinZ += ww;
			else if (dzRaw < -hw) boxMinZ -= ww;

			const boxMaxX = boxMinX + blockSize;
			const boxMaxZ = boxMinZ + blockSize;

			const r = entity.scale;
			const cpX = Math.max(boxMinX, Math.min(entity.x, boxMaxX));
			const cpY = Math.max(boxMinY, Math.min(entity.y, boxMaxY));
			const cpZ = Math.max(boxMinZ, Math.min(entity.z, boxMaxZ));
			const dx = entity.x - cpX;
			const dy = entity.y - cpY;
			const dz = entity.z - cpZ;
			if (dx * dx + dy * dy + dz * dz < r * r) return entity;
		}
		return null;
	}

	/**
	 * Weld a sphere into the build: it stops pursuing and never moves again,
	 * but stays as solid and as dangerous as any other. Nothing schedules its
	 * end — `hasPath` stays false and the despawn pass does the rest.
	 */
	trapSphere(entity: Entity): void {
		// A second growth through the same sphere must not restart the flash.
		if (entity.trapped) return;
		entity.trapped = true;
		entity.trappedAt = entity.age;
		entity.vx = 0;
		entity.vy = 0;
		entity.vz = 0;
		entity.attached = false;
		// Immovable in pair collision: others bounce off, it doesn't budge.
		entity.mass = Infinity;
	}

	despawn(id: number): void {
		const idx = this.entities.findIndex((e) => e.id === id);
		if (idx === -1) return;
		destroyEntityRenderData(this.entities[idx].renderData);
		this.entities.splice(idx, 1);
	}

	/**
	 * Shape-dispatched death consequence. Spheres explode + carve a crater;
	 * cubes petrify back into terrain. Caller removes the entity afterward.
	 */
	private killEntity(
		entity: Entity,
		player: PlayerContext,
		ww: number,
		onRegionChanged: RegionChangedFn,
	): void {
		if (entity.shape === Shape.Sphere) {
			this.explodeSphere(entity, player, ww, onRegionChanged);
		} else if (entity.shape === Shape.Cube) {
			// Cubes petrify into terrain — no blast, so no player hit.
			this.petrifyCube(entity, onRegionChanged);
		}
	}

	/**
	 * Sphere death — carve a spherical pocket of air around the death point,
	 * then shove the player radially outward and dock their BP.
	 */
	private explodeSphere(
		entity: Entity,
		player: PlayerContext,
		ww: number,
		onRegionChanged: RegionChangedFn,
	): void {
		const blockSize = this.world.blockSize;

		const carveRBlocks =
			(entity.scale * SPHERE_CARVE_RADIUS_FACTOR) / blockSize;
		const reach = Math.ceil(carveRBlocks);
		const r2 = carveRBlocks * carveRBlocks;
		const cbx = Math.floor(entity.x / blockSize);
		const cby = Math.floor(entity.y / blockSize);
		const cbz = Math.floor(entity.z / blockSize);
		let carved = false;
		for (let ix = -reach; ix <= reach; ix++) {
			for (let iy = -reach; iy <= reach; iy++) {
				for (let iz = -reach; iz <= reach; iz++) {
					if (ix * ix + iy * iy + iz * iz > r2) continue;
					if (
						this.world.setBlock(cbx + ix, cby + iy, cbz + iz, AIR)
					) {
						carved = true;
					}
				}
			}
		}
		if (carved) {
			onRegionChanged(
				cbx - reach,
				cby - reach,
				cbz - reach,
				cbx + reach,
				cby + reach,
				cbz + reach,
			);
			this.markFlowFieldDirty();
		}

		// Fires regardless of whether anything was carved — a blast in open
		// air still shoves the player and docks their BP.
		this.knockbackPlayer(entity, player, ww);
	}

	/**
	 * Radial blast effect on the player: an additive shove (stacked blasts
	 * compound) plus a BP/lockout hit. Both ride the same falloff `t`.
	 */
	private knockbackPlayer(
		entity: Entity,
		player: PlayerContext,
		ww: number,
	): void {
		const { pos: playerPos, vel: playerVel, hitState } = player;
		const blastR = entity.scale * SPHERE_BLAST_RADIUS_FACTOR;
		const hw = ww / 2;
		let dx = (playerPos[0] ?? 0) - entity.x;
		const dy = (playerPos[1] ?? 0) - entity.y;
		let dz = (playerPos[2] ?? 0) - entity.z;
		if (dx > hw) dx -= ww;
		else if (dx < -hw) dx += ww;
		if (dz > hw) dz -= ww;
		else if (dz < -hw) dz += ww;

		const d = Math.hypot(dx, dy, dz);
		if (d >= blastR) return;

		// Measure from the sphere's surface, not its center: a big sphere's body
		// holds the player a radius from the epicenter, so a center-based falloff
		// would dock the kick for size alone. (Radius factor > 1 keeps the
		// surface→rim band non-empty.)
		const surfaceDist = Math.max(0, d - entity.scale);
		const reach = blastR - entity.scale;
		const t = 1 - surfaceDist / reach; // intersection severity, 1 at surface → 0 at rim
		const impulse = SPHERE_BLAST_IMPULSE * t;

		// Up-bias keeps the direction defined when d≈0, resolving to straight up.
		let dirX = 0;
		let dirY = SPHERE_BLAST_UP_BIAS;
		let dirZ = 0;
		if (d > 1e-3) {
			dirX = dx / d;
			dirY = dy / d + SPHERE_BLAST_UP_BIAS;
			dirZ = dz / d;
		}
		const dl = Math.hypot(dirX, dirY, dirZ);
		playerVel.velX += (dirX / dl) * impulse;
		playerVel.velY += (dirY / dl) * impulse;
		playerVel.velZ += (dirZ / dl) * impulse;

		// BP/lockout hit: size folds in here (not into the impulse) so bigger
		// blasts cost more BP while the knockback peak stays size-invariant.
		const sizeFactor = entity.scale / SPHERE_BLAST_REFERENCE_SCALE;
		applyPlayerHit(hitState, SPHERE_BP_PENALTY * sizeFactor * t);
	}

	/**
	 * Cube death — collapse back into static terrain of its own material over
	 * its grid-aligned footprint, filling only air cells (never overwriting
	 * existing terrain). `setBlock` failing on unloaded chunks makes the
	 * "too far to petrify" case a silent fade for free — no explicit range gate.
	 */
	private petrifyCube(
		entity: Entity,
		onRegionChanged: RegionChangedFn,
	): void {
		const blockSize = this.world.blockSize;
		const n = Math.round((2 * entity.scale) / blockSize);
		const blockId = materials[entity.material].base.texLayer;
		const bx0 = Math.round((entity.x - entity.scale) / blockSize);
		const by0 = Math.round((entity.y - entity.scale) / blockSize);
		const bz0 = Math.round((entity.z - entity.scale) / blockSize);
		let deposited = false;
		for (let ix = 0; ix < n; ix++) {
			for (let iy = 0; iy < n; iy++) {
				for (let iz = 0; iz < n; iz++) {
					const bx = bx0 + ix;
					const by = by0 + iy;
					const bz = bz0 + iz;
					if (this.world.isSolid(bx, by, bz)) continue;
					if (this.world.setBlock(bx, by, bz, blockId))
						deposited = true;
				}
			}
		}
		if (deposited) {
			onRegionChanged(
				bx0,
				by0,
				bz0,
				bx0 + n - 1,
				by0 + n - 1,
				bz0 + n - 1,
			);
			this.markFlowFieldDirty();
		}
	}

	/**
	 * Begin the crush payload: lock the carve column (block coords) from the
	 * cube's current footprint and enter the telegraph phase. Locking here is
	 * what lets the eventual carve match exactly what the beam advertised —
	 * leaving the marked lane is the player's counterplay.
	 */
	private beginCrush(entity: Entity): void {
		const bs = this.world.blockSize;
		const s = entity.scale;
		const byHigh = Math.floor((entity.y - s) / bs) - 1; // first cell under the cube
		entity.crush = {
			phase: 'telegraph',
			elapsed: 0,
			done: false,
			bx0: Math.floor((entity.x - s) / bs),
			bz0: Math.floor((entity.z - s) / bs),
			n: Math.round((2 * s) / bs),
			byHigh,
			byLow: byHigh - (CRUSH_CARVE_DEPTH_BLOCKS - 1),
			floorY: (byHigh - (CRUSH_CARVE_DEPTH_BLOCKS - 1)) * bs,
		};
	}

	/** The locked carve column in world coords, at its canonical position. */
	private crushShaft(crush: CrushState): Shaft {
		const bs = this.world.blockSize;
		return {
			centerX: (crush.bx0 + crush.n / 2) * bs,
			centerZ: (crush.bz0 + crush.n / 2) * bs,
			halfWidth: (crush.n * bs) / 2,
			topY: (crush.byHigh + 1) * bs,
			bottomY: crush.byLow * bs,
		};
	}

	/**
	 * Advance the crush sequence one tick. Telegraph just runs the clock; on
	 * expiry it carves the column (hitting a player caught inside), then the
	 * cube plummets the now-empty shaft until it bottoms out.
	 */
	private advanceCrush(
		entity: Entity,
		dt: number,
		player: PlayerContext,
		ww: number,
		onRegionChanged: RegionChangedFn,
	): void {
		const crush = entity.crush;
		if (crush === null) return;
		crush.elapsed += dt;

		if (crush.phase === 'telegraph') {
			if (crush.elapsed >= CRUSH_TELEGRAPH_SECONDS) {
				this.crushCarve(entity, crush, player, ww, onRegionChanged);
				this.heatScars.add(this.crushShaft(crush));
				crush.phase = 'plummet';
				crush.elapsed = 0;
			}
			return;
		}

		// Plummet: straight down the carved (empty) shaft, collision-free —
		// Pass 2/2.5 skip crushing cubes. The carve decoupled fall speed from
		// remesh cost, so this is a pure drama knob. Bottom out → despawn pass.
		entity.y -= CRUSH_PLUMMET_SPEED * dt;
		if (entity.y <= crush.floorY) {
			entity.y = crush.floorY;
			crush.done = true;
		}
	}

	/**
	 * Resolve the crush impact: dock the player if they're standing in the
	 * locked column (wrap-aware, below the cube), then carve the shaft to air
	 * top-down. Top-down so a future beam-blocker block can halt the carve and
	 * spare what's beneath it. One remesh + one flow-field invalidation for the
	 * whole column — the economy that makes the beam beat an incremental smash.
	 */
	private crushCarve(
		entity: Entity,
		crush: CrushState,
		player: PlayerContext,
		ww: number,
		onRegionChanged: RegionChangedFn,
	): void {
		const bs = this.world.blockSize;
		const hw = ww / 2;
		const halfFootprint = (crush.n * bs) / 2;

		let dx = (player.pos[0] ?? 0) - entity.x;
		let dz = (player.pos[2] ?? 0) - entity.z;
		if (dx > hw) dx -= ww;
		else if (dx < -hw) dx += ww;
		if (dz > hw) dz -= ww;
		else if (dz < -hw) dz += ww;
		const inColumn =
			Math.abs(dx) <= halfFootprint + player.halfWidth &&
			Math.abs(dz) <= halfFootprint + player.halfWidth &&
			(player.pos[1] ?? 0) <= entity.y;
		if (inColumn) {
			applyPlayerHit(player.hitState, CRUSH_BP_PER_BLOCK * crush.n);
		}

		let carved = false;
		for (let by = crush.byHigh; by >= crush.byLow; by--) {
			for (let ix = 0; ix < crush.n; ix++) {
				for (let iz = 0; iz < crush.n; iz++) {
					if (
						this.world.setBlock(
							crush.bx0 + ix,
							by,
							crush.bz0 + iz,
							AIR,
						)
					)
						carved = true;
				}
			}
		}
		if (carved) {
			onRegionChanged(
				crush.bx0,
				crush.byLow,
				crush.bz0,
				crush.bx0 + crush.n - 1,
				crush.byHigh,
				crush.bz0 + crush.n - 1,
			);
			this.markFlowFieldDirty();
		}
	}

	private uploadTransform(
		entity: Entity,
		offsetX: number,
		offsetZ: number,
	): void {
		let model: Float32Array<ArrayBuffer>;
		if (entity.tip !== null) {
			// Tip composite:
			//   M = T(pivot + wrap) · R(axis, θ) · T(sourceOffset) · baseOri · S
			// Applied to a mesh vertex q: scale first, then base orientation,
			// then translate to sourceOffset from pivot, rotate around pivot,
			// and translate pivot to its world position. The wrap offset is
			// absorbed into the outermost translation so horizontal wrapping
			// works the same as the idle branch.
			const tip = entity.tip;
			const theta = tip.progress * tip.endAngle;
			model = mat4.translation([
				tip.pivot[0] + offsetX,
				tip.pivot[1],
				tip.pivot[2] + offsetZ,
			]);
			const rot = mat4.axisRotation(tip.axis, theta);
			mat4.multiply(model, rot, model);
			mat4.translate(model, tip.sourceOffset, model);
			mat4.multiply(model, tip.baseOrientation, model);
			mat4.scale(
				model,
				[entity.scale, entity.scale, entity.scale],
				model,
			);
		} else {
			model = mat4.translation([
				entity.x + offsetX,
				entity.y,
				entity.z + offsetZ,
			]);
			mat4.multiply(model, entity.orientation, model);
			mat4.scale(
				model,
				[entity.scale, entity.scale, entity.scale],
				model,
			);
		}
		let effectR = 0;
		let effectG = 0;
		let effectB = 0;
		let effectStrength = 0;
		if (entity.death !== null) {
			effectR = SPHERE_DEATH_TINT_R;
			effectG = SPHERE_DEATH_TINT_G;
			effectB = SPHERE_DEATH_TINT_B;
			effectStrength = sphereDeathTint(entity.death);
		} else if (entity.trapped) {
			effectR = TRAPPED_TINT_R;
			effectG = TRAPPED_TINT_G;
			effectB = TRAPPED_TINT_B;
			effectStrength = trappedPulseTint(entity.age - entity.trappedAt);
		} else if (entity.traits.includes(Trait.Breacher)) {
			effectR = BREACHER_TINT_R;
			effectG = BREACHER_TINT_G;
			effectB = BREACHER_TINT_B;
			const pulse =
				0.5 +
				0.5 * Math.sin(2 * Math.PI * BREACHER_TINT_HZ * entity.age);
			effectStrength = BREACHER_TINT_MIN + BREACHER_TINT_RANGE * pulse;
		}
		updateEntityTransform(
			this.device.queue,
			entity.renderData,
			model,
			effectR,
			effectG,
			effectB,
			effectStrength,
		);
	}

	private generateMesh(shape: Shape): CachedMesh {
		switch (shape) {
			case Shape.Sphere:
				return createIcosphere(3);
			case Shape.Cube:
				return createBeveledCube();
			default:
				return createIcosphere(0);
		}
	}
}
