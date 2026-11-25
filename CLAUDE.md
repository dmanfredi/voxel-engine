# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Pillarman is a WebGPU-based voxel engine prototype written in TypeScript. It renders Minecraft-like voxel terrain using 3D Perlin noise generation, greedy mesh optimization, and a skybox cubemap. Requires a WebGPU-capable browser.

## Commands

```bash
npm run dev          # Start Vite dev server (localhost:5173)
npm run build        # TypeScript type-check + Vite production build
npm run typecheck    # TypeScript type checking only
npm run lint         # ESLint with strict TypeScript rules
npm run lint:fix     # Auto-fix lint issues
npm run preview      # Preview production build locally
```

No test framework is configured.

## Architecture

### Render Pipeline (src/main.ts)

The application runs a multi-chunk render loop with four ordered passes (same `GPURenderPassEncoder`, different pipelines):

1. **Main geometry pass** — textured voxel mesh with depth write
2. **Wireframe pass** — optional barycentric debug overlay (additive blend)
3. **Entity pass** — non-voxel objects (enemies). Own pipeline, reuses main bind group 0 (shared VP + textures)
4. **Skybox pass** — cubemap rendered at depth=1.0 with `less-equal` test

After that pass ends, the **crush telegraph** (`crush-beam-renderer.ts`) runs as its own copy + pass when any beam is live: it copies the finished canvas and redraws it through a full-screen heat-shimmer composite that reads scene depth. That is why the canvas is configured with `COPY_SRC` and the depth texture with `TEXTURE_BINDING`.

The game loop uses `requestAnimationFrame` for continuous ticking (physics + AI + rendering). Rendering also triggers on resize.

### Chunk & Mesh Generation

- **block-builder.ts** generates a `Uint8Array(32³)` block array per chunk. Multiple generators available (Perlin terrain, Menger sponge, etc.), selected in block-builder.ts.
- **greedy-mesh.ts** — AO-aware greedy meshing. Pure function: takes a padded block array + flat property arrays, returns vertex data. No World dependency — runs identically on main thread (sync initial load) or in a web worker (async runtime). See "Greedy Mesher Details" below.
- **mesh-worker.ts** — Comlink-exposed web worker that runs `greedyMesh`. Receives `BlockProps` once at init, then processes mesh requests with transferred buffers.
- **mesh-scheduler.ts** — Single-worker scheduler with key-based dedup, revision-checked stale result rejection, and priority queue (interactive > streaming). Main thread code submits jobs via `scheduleMesh()` and receives results via callback.

### Greedy Mesher Details (src/greedy-mesh.ts)

The mesher is a pure function: `greedyMesh(paddedBlocks, cx, cy, cz, blockSize, blockProps)`. It takes a `Uint8Array((CHUNK_SIZE+2)³)` — the chunk's blocks plus a 1-block border from all 26 neighbors — so every block lookup (including diagonal AO reads) is a single flat array access. `World.buildPaddedBlocks()` assembles this on the main thread by pre-fetching 26 neighbor chunks and copying border cells directly from their block arrays.

The mesher runs in three phases and has several non-obvious design decisions:

**Phase 1 — Mask Building (per slice):**

- Sweeps all 3 axes. For each axis, `u = (axis+1)%3`, `v = (axis+2)%3`.
- Checks blockA (at `d`) vs blockB (at `d+1`) — solid/air boundary = face.
- AO is computed here: for each face's 4 corners, checks 3 neighbor blocks on the air side (2 edge-adjacent + 1 diagonal). Standard `vertexAO` formula: both sides solid → 0, otherwise `3 - count`.
- AO is packed into the mask value: `direction * (1 + aoPacked)` where `aoPacked` is 8 bits (2 per corner). This means merge checks (`mask[a] === mask[b]`) inherently enforce matching direction AND AO.

**Phase 2 — Greedy Merge (per slice):**

- Standard greedy rectangle expansion: extend width along u, then height along v.
- Conservative AO merging: faces only merge if mask values are identical (same direction + same AO at all 4 corners). Stricter than edge-compatible merging but guarantees correct GPU interpolation.

**Phase 3 — Quad → Vertex Conversion:**

- **Normals**: derived from `axis` + `positiveFacing`.
- **AO**: integer 0-3 mapped through `AO_CURVE = [0.2, 0.45, 0.7, 1.0]` to a per-vertex float.
- **UVs** — three invariants:
    1. _World-aligned origins_: UVs use absolute block position (`originU/scale`, `originV/scale`), not quad-relative. Adjacent quads that couldn't merge still tile seamlessly at any `textureScale`.
    2. _No V-inversion_: UV = `position / scale` directly. Inverting V breaks world-alignment because V at a given position would depend on quad origin + size.
    3. _Axis 0 rotation_: X-facing faces swap U/V so texture V always maps to world Y (keeps textures upright on walls).
- **Triangulation flip**: when `ao0 + ao2 > ao1 + ao3`, splits along v1-v3 diagonal instead of v0-v2 to avoid AO interpolation artifacts.
- **Winding order**: positive=CCW, negative=CW. Combined with flip: 4 triangle orderings total.

**Vertex format**: `pos(3) + normal(3) + uv(2) + ao(1) + texLayer(1 as u32) = 10 floats = 40 bytes`. The wireframe shader reads the same buffer as storage, striding by `10u`.

### Physics & Collision (src/movement.ts, src/collision.ts)

Minecraft-style physics with tick-based simulation:

- **movement.ts** — Minecraft-like physics tick: gravity, jump velocity, ground/air drag, horizontal acceleration. Jumps clamp away downward velocity and add, so one taken while falling delivers full height and one taken while rising stacks. A mid-air second jump spends an air charge that landing restores; the jump cooldown runs purely on time and is the only rate limiter. Uses `MC_TICK = 0.05` as the reference timestep; all physics values scale by `dt/MC_TICK`. Two modes: physics movement (default) and freecam (`FREECAM` function, toggled via debug panel).
- **collision.ts** — AABB-vs-voxel-grid collision. `moveAndCollide()` resolves axes independently (X → Z → Y order). Player AABB is defined relative to eye position: feet at `pos.y - height`, top at `pos.y`. Returns per-axis collision flags (`onGround`, `collidedX`, `collidedZ`, `collidedCeiling`) plus `steppedUp`. A blocked horizontal move gets a second attempt from a raised start (**auto-step**), gated on pre-move ground contact and full AABB clearance at the landing — see `notes/systems/auto-step.md`.

The player is **not** an entity — deliberate, see `notes/systems/entity-physics-and-ai.md`. Sphere-vs-sphere collision is built (entity-vs-entity); player remains a special-cased AABB. Revisit the player-as-entity refactor when enemy density / interaction complexity justifies unifying them.

### Entity System (src/entity.ts, src/entity-renderer.ts, src/icosphere.ts, src/entity-physics.ts, src/entity-ai.ts)

Non-voxel objects (enemies, future projectiles). Managed by `EntityManager` in `src/entity.ts`. Entities are defined by 5 composable axes: **Shape** (mesh geometry, e.g. Sphere), **Material** (texture + physical stats from the `materials` table), **Role** (AI strategy: Rush / Zone / Crush), **Size** (scale), **Traits** (bolt-on modifiers, currently empty). The material table is the primary tuning surface — read by rendering (texture layer, tile density), physics (restitution), and AI (baseSpeed). `mass` and `restitution` are cached on each Entity at spawn (mass = `density * size² / NORMALIZATION`) so hot paths don't re-look-up per frame.

Per-frame flow runs in **three passes** over the entity list: (1) `entityAITick` → `entityPhysicsTick` for each entity (AI writes velocity, physics integrates and resolves voxel + player collisions); (2) `resolveSpherePair` for each (i,j) sphere pair (mass-weighted depenetration + impulse response); (3) render-offset → `uploadTransform` for each entity. Splitting pair resolution into its own pass guarantees it sees finalized post-integration positions on both sides.

- **entity-renderer.ts** — Dedicated pipeline slotted between wireframe and skybox passes. Per-entity group-1 uniform (`model: mat4x4f, texLayer: u32, texScale: f32`, 80 bytes). Shares block texture array — entity materials map to block texture layers.
- **icosphere.ts** — Procedural unit-icosphere via midpoint subdivision. Non-indexed triangle list to sidestep UV-seam index splits.
- **entity-physics.ts** — Semi-implicit Euler mirroring `movement.ts`. Sphere-vs-voxel uses **closest-point narrowphase + contact-normal response** (not axis-separated — spheres need surface normals). Restitution is a pair property combined with `max()`. Resting-contact threshold prevents gravity-induced micro-bouncing. Also exports `resolveSpherePair` for sphere-vs-sphere collisions: wrap-aware contact normal, mass-weighted depenetration, classical impulse formula `j = factor·v_inward / (1/mA + 1/mB)`, momentum-conserving, grounded-flag inheritance for stacks. Wrap-aware throughout.
- **entity-ai.ts** — Role-dispatched behaviors. Only `Role.Rush` implemented: wrap-aware straight-line thrust toward player, drag-driven natural turning, mid-air steering enabled. Mass-scaled per entity: `effectiveAccel = baseAccel·baseSpeed/mass` and `dragPerTick = baseDrag^(1/mass)` — heavy spheres ramp up AND ramp down slowly while terminal speed stays roughly mass-invariant. New roles = new switch case.

See `notes/systems/entity-system.md` and `notes/systems/entity-physics-and-ai.md` for deeper design rationale and deferred decisions.

### Projectile & Tool System (src/tool.ts, src/projectile.ts, src/projectile-manager.ts, src/projectile-renderer.ts, src/growth.ts)

The player's interface to the world. **Tools** are singletons held in `gameState.tools` (a hotbar slot array); `gameState.selectedToolIndex` is the index of the currently held tool. Each Tool bundles an LMB action (fire a mining projectile) and an RMB action. RMB launches a **build projectile** when the tool has one — its impact hands off to `growth.ts`, which lays a planner-determined structure down over time — and otherwise falls back to resolving a `BuildProfile` against the raycast target to place cells immediately. A projectile's `effect` selects its contact resolution: Mine sweep-breaks the whole overlap, Build stops at first contact and hands the site to `growth.ts` — or, if it touched nothing, hands over the end of its flight path instead, leaving `GrowthProfile.requiresContact` to decide whether a faceless site builds anything. Only build projectiles are free-fire on RMB; instant placement still needs a face in reach. Cooldowns are independent and mutable on the Tool object, so they survive slot switches. Both LMB and RMB autofire while their button is held — the cooldown is the rate-limiter. `canFire(tool, side, gameState)` is the one-place gate consulted before each fire.

**Projectiles** spawn at a camera-local offset, travel in a straight line, and break the first solid block their OBB hitbox overlaps each tick. Every contact breaks its block — a projectile never stops without destroying something. `strength` decrements by the block's `hardness` on each break and the projectile disposes once it hits zero, so `strength` gates penetration depth, not the break itself (the killing blow still lands). Each Projectile carries a `sourceTool` back-reference so the break callback dispatches per-tool effects (BP payout, future FX) off the tool, not via attached closures. Render-time wrap mirrors the entity manager — canonical `position` stays in `[0, ww)`, only the rendered model matrix sees the offset.

The renderer is its own pipeline (no texture sampling, no fog, hardcoded shader color) — much simpler than the entity pipeline because projectiles are short-lived markers, not lit geometry.

**Welding** is the counter to sphere enemies, and lives in the growth loop rather than in any combat system. The growth manager gates placement on `cellIsFree` (world geometry only) and never on entity overlap, so a cell landing inside a sphere places anyway and calls `sphereAtBlock` → `trapSphere` on the way through. Any contact welds — there is no coverage threshold. `trapped` affects **movement and nothing else**: pursuit skipped, velocity pinned, voxel resolution skipped (it resolves overlap, so it would eject the sphere from the blocks holding it), mass infinite. A welded sphere still stops projectiles, still collides with other spheres, still blocks `tryPlaceBlock`, and still registers player contact — which cuts its fuse. Nothing schedules the aftermath; it never raises `hasPath`, so the existing no-path despawn runs it to its ordinary telegraphed detonation. Spheres are not yet solid to the *player* (sphere-vs-player depenetration moves the sphere, not the player) — deferred, and true of every sphere, not just welded ones.

Projectiles reach enemies by extending the solidity question rather than gaining a collision system: an entity-occupied cell reads as solid in the sub-step loop, so a mine bolt terminates there (after that sweep lands) and a build bolt impacts there. An entity impact site is reported **one cell deeper along travel** than the struck cell — planners seat clear of the impact cell because terrain fills it, and an entity doesn't, so without the shift a structure stops against the enemy instead of growing into it. Nothing welds on impact; growth cells landing in the sphere is the only path, so future planners inherit the mechanic for free. See `notes/systems/growth-and-build-projectiles.md`.

See `notes/systems/projectile-and-tool-system.md` for the full design rationale, deferred work, and tuning surface.

### Block Placement (src/placement.ts)

`world.setBlock` is the low-level mutation primitive (for terrain gen, chunk streaming, block breaking — anything without gameplay rules). **Gameplay-driven placement** (right-click, auto-scaffold, future enemy AI) goes through `tryPlaceBlock(world, entityManager, bx, by, bz, blockId)`, which currently rejects placements that would overlap a sphere enemy (cubes are not tested — nothing yet needs them to obstruct). When adding new block-placing code paths, use `tryPlaceBlock` unless you specifically need to bypass the rules. Placers that lay down many cells per frame (the growth manager) instead pair `cellIsFree` — a non-mutating emptiness test, stricter than `tryPlaceBlock`, which overwrites — with a single flow-field invalidation for the whole batch. It carries no entity rule because that placer answers entity overlap itself (see **Welding** below).

### Shaders

All WGSL shaders are defined as TypeScript string constants:

- **shader.ts** — main vertex/fragment with `mat4x4` view-projection uniform, per-face brightness (top=1.0, Z-sides=0.8, X-sides=0.6, bottom=0.5), per-vertex AO multiplied into final color
- **wireframe.ts** — barycentric edge detection with smooth antialiasing
- **skybox.ts** — cubemap sampling using `viewDirectionProjectionInverse` uniform; also handles cubemap texture loading and mipmap generation
- **shared.ts** — reusable WGSL binding declarations
- **entity-renderer.ts** (embedded WGSL) — smooth-diffuse + sky-tinted specular for spheres; UV scaled by per-entity `texScale` for size-independent texture density

### Supporting Modules

- **block.ts** — `BlockId` as numeric constants (`AIR`, `MARBLE`, `BRICK`, `DARK_MARBLE`), `BlockRegistry` mapping IDs to properties (solid, textureScale, restitution). `BlockProps` interface + `extractBlockProps()` for serializing registry data to workers.
- **world.ts** — Chunk-based world (`Map<string, Chunk>`), horizontal wrapping via modular arithmetic. `getBlock`/`setBlock`/`isSolid` wrap X/Z internally.
- **chunk-loader.ts** — Vertical chunk streaming around player.
- **mesh-scheduler.ts / mesh-worker.ts** — Worker-based meshing with priority queue, key-based dedup, revision-checked stale-result rejection.
- **auto-climb.ts** — Places a BRICK block at player's feet when there's a gap (scaffolding mechanic). Uses `tryPlaceBlock`.
- **raycast.ts** — DDA raycasting into the voxel grid for block targeting.
- **game-state.ts** — BP counter, hotbar slot array (`tools`), and the selected tool index. Persistent gameplay state.
- **toolbar.ts** — Hotbar UI. Binds `1`-`4` and the scroll wheel to slot selection; writes through to `gameState.selectedToolIndex` via an `onSelect` callback so the toolbar holds no state of its own.
- **debug.ts** — stats.js FPS counter + Tweakpane panel (wireframe toggle, freecam toggle, vertex count, hitch detector, fog/lighting tuning)

### Camera & Input

FPS-style camera with pointer lock. WASD movement, Space jump (or freecam up), Shift freecam down. Mouse look with pitch clamped to ±88°. Uses `KeyW`-style codes (layout-independent).

## TypeScript Configuration

Strict mode with additional flags: `exactOptionalPropertyTypes`, `noImplicitReturns`, `noFallthroughCasesInSwitch`. `noUncheckedIndexedAccess` is **off**. Target ES2022, ESNext modules. WebGPU types via `@webgpu/types`. Uses `verbatimModuleSyntax` (requires `import type` for type-only imports).

## Code Style

Respect the TypeScript and ESLint configurations as they are. Do not suppress lint rules with `eslint-disable` comments (e.g. `@typescript-eslint/no-non-null-assertion`). If the checker complains, fix the underlying type issue instead — use narrower types, union types, or runtime guards so the code is provably correct without escape hatches.

ESLint uses `strictTypeChecked` + `stylisticTypeChecked` rulesets. Two rules are explicitly turned off: `prefer-optional-chain` and `no-unnecessary-condition`.

After making code changes, always run `npx prettier --write "src/**/*.ts"` to format before committing or finishing.

### Comment Discipline

Comments earn their keep by carrying *load-bearing why*: non-obvious design choices, invariants the code can't enforce, future-pointers that prevent premature generalization, and pointers to `notes/` design docs. They do **not** restate what the next line of code already says, re-establish architecture that lives in CLAUDE.md or notes/, stack adjectives ("crucial", "carefully"), or narrate fall-through paths the reader can already see.

When writing or revising comments, prefer the tighter form. Example — `cubeAITick`:

Before (verbose, restates the signature, narrates the early return):

```ts
/**
 * Per-frame cube AI tick. Decrements the cube's tip cooldown; on expiry,
 * attempts a tip toward the player if the cube is grounded.
 *
 * Cooldown ticks regardless of `grounded` — if a cube is airborne when its
 * timer expires, the next grounded frame fires immediately rather than
 * stalling for another full interval. Mid-tip cubes (`entity.tip !== null`)
 * are skipped entirely; the tip animation will complete on its own and the
 * next idle frame picks up here.
 */
```

After (load-bearing only — the *why* of cooldown ticking when ungrounded):

```ts
/**
 * Tick cooldown; on expiry, attempt a tip if grounded. Cooldown ticks
 * regardless of grounded so airborne cubes fire on the next grounded
 * frame rather than waiting a full interval. Mid-tip cubes skip entirely.
 */
```

**Keep comments timeless.** Prose ages faster than code; favor framings that survive tuning changes and content churn.

Don't write:

- **Version refs** (`v1`, `for v1`) — say `currently` or drop the hedge.
- **Specific values in prose** (`speed=30`, `0.15s cooldown`, `up to four BRICK`, `150px tall`, `bottom 30px`) — the code states them, and they'll change; a value in prose is just a second copy waiting to drift. Describe the principle, not the number (e.g. "the visible fraction", not "the bottom 30px"). Applies to tuning constants and layout/dimension values alike, including ones mirrored from CSS.
- **Specific block/tool/material names in cross-cutting docs** (`MARBLE`, `BRICK`, `DARK_MARBLE`) — content churns; reference the concept (`soft blocks`) or omit.
- **Historical anchors** (`the old behavior`, `pre-tools`, `carried over from`, `formerly`) — once the predecessor is gone, the comparison is dead weight.
- **Tuning justifications for stubs** (`no tool fires fast enough to matter` on a stubbed cap) — the *reason* for the stub is itself a tuning artifact. Just say it's stubbed.

Do write:

- **Prospective flags** — `(TODO when art lands)`, `(future)`, "field-shaped hole". These mark incompleteness explicitly instead of pretending the present is the end state.
- **Designed seams** — "when per-profile meshes land, this becomes a richer `{ mesh, color, ... }` visual struct". Describes architecture, not the present version.
- **Concrete external references** — `Minecraft-style`, `Amanatides & Woo`. Points to durable artifacts.

Dead code kept as a "we tried this, here's why we didn't keep it" record (e.g. the commented-out friction block in `sphere-physics.ts`) is fine — that's a load-bearing warning, not noise.

## Key Dependencies

- **wgpu-matrix** — vec3/mat4 math
- **noisejs** — Perlin noise terrain generation
- **tweakpane** — debug UI controls
- **stats.js** — FPS monitoring
- **comlink** — worker message passing (wraps postMessage into async function calls)

## Further Reading

Deeper design rationale and "what's deferred and why" notes live in `notes/`; start at `notes/_index.md`:

- `notes/systems/entity-system.md` — entity taxonomy, mesh generation, render pipeline, lifecycle
- `notes/systems/entity-physics-and-ai.md` — physics model, AI dispatch, cross-cutting patterns (wrap handling, material table), explicitly deferred work
- `notes/systems/spawning-and-despawning.md` — enemy lifecycle: born-from-blocks spawning, Director pacing, despawn conditions, Shape-dispatched death (sphere explode/carve/knockback, cube petrify)
- `notes/systems/flow-field.md` — shared BFS pursuit field (the smart-pathing bubble around the player) spheres navigate by
- `notes/systems/sticky-spheres.md` — flow-field invalidation + sphere drop-zone spawning
- `notes/systems/cube-enemy.md` — cube enemy design + phased plan (beveled mesh, AABB physics, tipping movement, climb-by-placing); the running cube reference
- `notes/proposals/cube-tip-placement-animation.md` — designed-not-built: tip-scaffold blocks falling in rather than popping
- `notes/systems/projectile-and-tool-system.md` — Tool + BuildProfile types, projectile runtime, OBB hitbox + SAT, render pipeline, input flow, deferred work
- `notes/systems/growth-and-build-projectiles.md` — building as a projectile: planners as the variation point, growth as a process, what is deliberately not routed
- `notes/systems/void-floor.md` — rising void hazard (the "fire floor"): bands, chunk-delete floor, design intent, stubbed seams
- `notes/systems/physics-and-collision.md` — player physics and AABB-vs-voxel collision (predates entity work)
- `notes/systems/auto-step.md` — walking up one-block ledges: guards, view smoothing, why no step-down
- `notes/systems/skybox-integration.md` — skybox setup
- `notes/TECHNICAL-ROADMAP.md` — phased plan + current progress
- `notes/GAME-DESIGN.md` — game concept and design pillars
