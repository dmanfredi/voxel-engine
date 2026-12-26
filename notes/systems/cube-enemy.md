# Cube Enemy — Design & Phasing

## Status

Phases 1–4 are built and live in gameplay: beveled mesh (`cube.ts`), AABB-vs-voxel physics + the tipping primitive (`cube-physics.ts`), auto-scaffold navigation, climbing, and an autonomous greedy AI (`cube-ai.ts`). Cubes spawn from terrain (`Role.Crush` in the spawn table) and petrify back into blocks on death. **Phase 5 — Role behaviors — is partly in:** Crush climbs to perch above the player, telegraphs with a red column, then carves a shaft straight down and plummets through it; Zone is not yet implemented. This doc is the running reference.

## Concept (original notes)

The basic cube enemy works like so:

- To make them a little more visually distinct, we bevel the edges. There's an old branch that tried this with chunk meshes — may be useful reference.
- They move along the world axes, but they do **not** slide. Instead they "walk" — imagine a cube sitting flat on a table; to roll, it would rise up on an edge then fall on its side. This is not just cosmetic; the cube hit logic needs to take it into account.
- For cube-on-sphere collision, keep it simple: a cube is unmovable. Spheres collide with it like they do any block. It's a solid wall to them.
- Cubes can navigate in **any** direction — including up into the air.
- When climbing (no solid block to path on), the cube attempts to **create a block beneath itself**. If it fails, it cannot climb. Moving up may mean creating two blocks: one in front, then one atop that for the cube to climb onto. The exact sequencing is open.
- In practice, a cube does not roll fast. It's roll-over → pause → roll-over → pause, not a continuous tumble.

## Architectural fit

What's already in place that this design leans on:

- **Shape enum + mesh cache.** `EntityManager` keys its `Map<Shape, CachedMesh>` by shape, so adding a cube generator is purely additive — first `Cube` spawn runs the generator, subsequent spawns reuse the buffer. Same as spheres.
- **Entity render pipeline.** Already takes `pos+normal+uv` (32-byte stride). A beveled cube fits the same vertex format and pipeline. Smooth diffuse lighting already in the shader produces correct per-face shading on flat faces.
- **`entity.orientation` matrix.** Already exists for spheres' visual rolling. Naturally extends to cube tip animation — a tipping cube is just rotating around an edge.
- **`tryPlaceBlock` placement guard.** Already rejects placements that would crush an entity. Directly relevant: a cube trying to place a climb-block under another entity will fail, which is the desired behavior.
- **Material table.** Cubes pick up texture, density, restitution from the same table as spheres. A marble cube samples MARBLE; a brick cube samples BRICK. No new system needed.

## Phasing

### Phase 1 — Beveled cube mesh + static spawn

- New `src/cube.ts` mirrors `src/icosphere.ts`: pure function returning vertex data in the existing entity format (`pos+normal+uv`, 32-byte stride). Bevel radius is a parameter.
- Smooth normals across the bevel, hard normals at the flats → requires split vertices at the bevel/flat boundary. Non-indexed is fine (icosphere already established this pattern).
- Per-face planar UVs; bevels eat a sliver of texture along each edge. The entity shader's smooth diffuse lighting will produce per-face shading on the flats and a soft highlight along bevels — no shader changes needed.
- Spawn one in `main.ts` for visual verification. Walk around it from all angles.
- **Reference:** the old chunk-mesh bevel branch. Worth peeking at before starting; even if the geometry doesn't transfer 1:1 (chunks bevel cross-block edges, an entity bevels its own 12 edges), corner/edge math may save time.

### Phase 2 — Cube physics: gravity + AABB-vs-voxel, sphere bounces off cubes

- Cube-vs-world collision is AABB-vs-voxel, axis-separated — the same model the player uses. Don't reuse the sphere closest-point path; cubes have flat faces and corners, not radii.
- Sphere-vs-cube: extend the sphere narrowphase to include cube entities as additional AABBs. From the sphere's POV it's "a block at an arbitrary position." The cube treats sphere impacts as immovable — infinite-mass case of the existing impulse formula falls out cleanly (cube velocity unchanged, sphere reflects).
- No movement yet — cubes just fall and sit.

### Phase 3 — Tipping movement primitive ✅

Implemented. Resolved decisions:

- **State machine.** Two states: `idle` (`entity.tip === null`) and `tipping` (populated `TipState`). No separate settle phase — the commit step at `progress >= 1` folds the 90° rotation into `entity.orientation` and returns directly to idle.
- **Position snap.** Entity `x/y/z` snaps to the destination cell at tip start. `TipState` stores the pivot, source→pivot offset, rotation axis, and pre-tip orientation so the render transform can arc the cube visually from the source to the destination while the canonical position stays grid-aligned. Keeps physics and pair collision simple (they see a stable post-snap position, though pair checks are skipped for tipping cubes regardless).
- **Composite transform.** `M = T(pivot + wrap) · R(axis, θ) · T(sourceOffset) · baseOrientation · S(scale)`. Wrap offset is absorbed into the outermost translation to match horizontal world wrapping. `sourceOffset = sourceCenter − pivot` is `(−dx·s, s, −dz·s)` for the 4 axis-aligned directions. Rotation axis is `cross(up, direction) = (dz, 0, −dx)`; 90° around this maps `+Y → direction` (top face becomes the leading face).
- **Mid-tip collision: Option A.** Tipping cubes skip physics entirely (no gravity, no voxel collision) and are excluded from sphere-vs-cube pair resolution — spheres pass through them for the ~0.4s arc. The cheat is brief and the alternative (swept AABB across the arc) isn't worth the complexity until a concrete gameplay case demands it.
- **Feasibility check.** Rejects a tip if any destination cell is solid, or if any cell directly below the destination footprint is air (nothing to land on). Failed tips log `console.warn` — debug-only for now, AI will just pick a different direction.
- **Tip duration.** Starts at ~0.3s per tip for a reference-size cube; controlled at the material level via `tipSpeed` (see Phase 4 notes). Linear easing. Ease-in/out deferred — easy swap inside `advanceCubeTip`.
- **AI integration.** Not wired yet. Debug trigger: `KeyT` keybind calls `EntityManager.tipAllCubesTowardPlayer`, which picks the dominant horizontal axis from each cube to the player and calls `startCubeTip`.
- **Textures tumble with the cube.** `baseOrientation` is captured at tip start and composed into the transform; the final rotation folds into `entity.orientation` at commit. Directional textures (brick) rotate with the cube across tips — intended.
- **Corners intentionally excluded.** Only the 4 axis-aligned edge pivots; no diagonal / corner tipping.

### Phase 4 — Navigation + climbing

**Horizontal walk + auto-scaffold (in progress).** `EntityManager.tryTipCube` wraps `startCubeTip` with a scaffolding step: before delegating to the physics primitive, it fills any air cells in the N³ region directly beneath the destination with the cube's own material (dark-marble cube → DARK_MARBLE blocks, etc.). Two-phase commit — validate all scaffold cells against entity overlap first, then mutate + remesh together. If any cell would crush an entity, the whole tip stalls; no partial scaffold. `onBlockChanged` is passed in by the caller (matches the `autoClimb` pattern) and gets one call per placed block.

Simplifications kept per spec:

- Always places the full N³ sub-cube, even when only N×N×1 is geometrically needed — deep pits get filled in. Simpler than calculating the minimal fill, and the "cube leaves a trail" look is intentional.
- Existing solid blocks beneath destination are never overwritten. Only air cells become scaffold.
- Scaffold is free (no BP cost). Deferred until the economy needs it.

Debug trigger still `KeyT` — calls `tipAllCubesTowardPlayer` which now routes through `tryTipCube`. No autonomous AI cadence yet; will add per-cube idle timer + direction-selection once scaffold is playtested.

**Climbing (done).** Climb is a 180° single-rotation tip around the top-forward edge of the adjacent wall (shared with the cube's top-leading edge) — a handspring arc. `direction` now carries a `dy` component: `dy=0` is horizontal (90°), `dy=1` is climb (180°). `startCubeTip` branches on dy for pivot Y offset (`-s` horizontal, `+s` climb), sourceOffset Y (inverted), and `endAngle` (π/2 vs π). The rotation axis and destination-beneath scaffold formula are identical — the N³-beneath-destination region is "the ground" for horizontal and "the wall" for climb, and filling its air cells handles both "fill pit" and "complete/create wall" cases with no special-casing.

`tipAllCubesTowardPlayer` now uses a greedy climb fallback: try horizontal first, fall back to climb in the same direction if horizontal is blocked (typically by a wall). Fallback succeeds whenever the upper destination cells are clear.

Intentional geometry note: the 180° arc sweeps the cube up and over through a peak ~s·√2 above the pivot before landing on top of the wall. Reads as a handspring / pole-vault motion. Option A (tipping cubes non-collidable) hides any awkwardness during the arc. Revisit with easing curves or split-primitive climbs if the motion looks bad in playtest.

**Move selection — scored greedy locomotion (done).** Each tip attempt is a scored argmax over the full candidate set (4 axis-aligned walks + 4 climbs) in `tipCubeTowardTarget`: score every candidate by the wrap-aware distance from its destination cell to the target, try the best-improving feasible one (`tryTip` validates + commits, mutating only on success, so blocked candidates fall through). Commit only if a candidate strictly improves over standing pat; otherwise no tip this attempt. This replaced an earlier hardcoded priority ladder (dominant-axis walk → same-axis climb) that couldn't try the perpendicular axis when the preferred one was blocked — the full enumeration gets that cross-axis fallback for free.

Why greedy suffices despite the usual local-minima objection: a cube builds its own floor (scaffold) and climbs any wall, so walls and pits — the obstacle classes that create concave traps — are removed rather than routed around, leaving a near-convex navigable space where greedy is near-optimal. Reactive (re-decided every tip), so it absorbs the moving player and changing terrain with no path to invalidate. The vertical zigzag toward a target straight overhead is **emergent**, not coded: from directly below, each climb that lands offset-and-up beats standing pat and the next climb back over the top improves further, so greedy alternates sides on its own (no stored climb-direction state). Scaffold trail roughly doubles vs. a single-direction climb — the visible cost of staying within the tipping aesthetic.

The scorer is the depth-1 case of lookahead and shares its machinery (a scalar objective over candidate states); raising the depth is a future pass, as is a proactive stuck-breaker. Until then a stuck cube (no improving move) takes no tip and the despawn no-path timer recycles it.

**Autonomous AI cadence (done).** Per-cube `tipCooldown` (seconds-to-next-tip) ticks down each idle frame; on expiry, if the cube is grounded, the AI runs `tipCubeTowardTarget` (whether or not it ends up tipping) and resets to the entity's cached `tipInterval`.

**Per-entity tip timing.** Two cached fields drive cadence, analogous to how sphere AI caches `mass`/`restitution`:
- `tipDuration = (size / REF_SIZE) / mat.tipSpeed` — **linear in size, density-independent, inversely material-scaled**. `tipSpeed` reads as "tips per second at reference size": a size-10 cube at `tipSpeed = 3.3` takes ~0.3s per tip; size-5 takes half that; size-20 takes double. Because each tip covers `2·size` world units, net world-space chase speed is roughly constant across sizes — a big cube has a long stride but takes proportionally longer to complete it, so both small and large cubes feel about as threatening. No base constant — the material value is the sole magnitude knob.
- `tipInterval = 1 / mat.tipRate`. `tipRate` reads as "tip attempts per second" — the AI chase aggression.

**Two per-material knobs (`tipSpeed` + `tipRate`) fully define cube movement.** They're intentionally split rather than folded into one "speed" number:
- `tipSpeed` is the **rotational agility** cap. It shrinks the tip animation itself, so it sets the theoretical top speed: no matter how often the AI tries to tip, a tip still takes `tipDuration` seconds. Max world-space speed ≈ `2·size / tipDuration`.
- `tipRate` is the **aggression / eagerness to chase**. It shrinks the idle time between tips. Cranking it past the point where the cube is tipping continuously hits a ceiling at the `tipSpeed` cap — "tip more often" can't beat "each tip takes X seconds."

Parallel to sphere-only `baseSpeed`, but cubes need two knobs because discrete tipping has both a per-tip duration and an inter-tip gap, and those shape the feel independently (a snappy-but-hesitant cube vs a sluggish-but-relentless one are both expressible). These are the primary material-level tuning surface for cube difficulty.

Why not mass-scale the animation? Initial design used `tipDuration ∝ mass`, but mass scales with `size²`, so a 2× larger cube ended up 4× slower per tip — big cubes felt stuck in tar. Physically, tip period for a uniform cube under gravity depends only on geometry (it's a pendulum), not inertia, so linear-in-size is both simpler and more physically honest. Density still drives `mass` for all impulse/restitution physics; it just no longer dictates animation tempo. A dense cube and a light cube of the same size tip at the same visual rate — per-material slowdown goes through `tipSpeed` (duration) and `tipRate` (cadence) instead. Spawn-time cooldown is randomized in `[0, tipInterval)` so groups don't fire in lockstep.

Why no base constants? Earlier iterations had `tipDuration = BASE_TIP_DURATION · (size/REF_SIZE) / mat.tipSpeed` and `tipInterval = BASE_TIP_INTERVAL / mat.tipRate`, which left two magnitudes (global base vs per-material multiplier) fighting for the same job on each side. Folded both bases into the material values directly: `tipSpeed` reads as "tips per second at reference size" and `tipRate` reads as "attempts per second". Per-material values are the single magnitude knobs; no global constants to re-tune separately.

Targeting splits into two layers — the Phase 5 seam. `cubeTarget(playerPos)` returns the world-space point the cube wants (the player today; Crush/Zone will branch on `entity.role` to aim above the player or at a ring). `tipCubeTowardTarget` is the role-agnostic locomotion that closes on whatever target it's handed. Roles change the destination, not the movement.

Ordering inside `EntityManager.update` Pass 1: AI fires first (may start a tip), then physics/tip-advance dispatch picks up the new state. Cooldown ticks regardless of `grounded` — an airborne cube whose timer expires fires the instant it lands rather than waiting another full interval.

**Still to do:**

- **Proactive stuck-breaker.** A cube with no improving move waits and eventually despawns (no-path timer). A perturb-to-escape (or depth-N lookahead) would free it from concave overhangs — the one local-minimum class scaffold+climb don't remove (a ceiling directly above blocks the climb). Deferred until playtest shows it mattering; it'll want `hasPath` to track *progress* rather than just *mid-tip* so a laterally-sliding cube still recycles when genuinely stuck.
- **Deliberate descent.** No down-candidate in the move set — a cube can't reach a target below it without falling, and falling is reserved as a death behavior (smash through to the void). Reaching a player who is below awaits that primitive.

### Phase 5 — Roles on top

`Role.Zone` and `Role.Crush` are **targeting strategies** layered on the same movement primitive — they don't reimplement movement. `cubeTarget` branches on role; locomotion is untouched.

- **Crush — implemented.** `cubeTarget` aims a fixed height above the player, so the existing climb locomotion towers up over them with no new pathing. On reaching the perch the AI calls `beginCrush`; EntityManager then runs a telegraph → carve → plummet sequence (`CrushState`):
    Arrival is size-aware: the player's column must lie beneath the cube's footprint, and the vertical tolerance includes the cube's half-size plus one block so the size-scaled tip stride cannot stop just short of the exact perch point.
    1. **Telegraph** — the cube freezes and the locked N×N column is held for a hold window (the player's dodge). The lane is locked at this instant so the carve matches exactly what the telegraph advertised.
    2. **Carve + hit** — the column is carved straight down to a deep shaft in one batched remesh, **top-down** so a future beam-blocker block can halt it and spare what's beneath. A player standing in the column (wrap-aware, below the cube) takes a BP hit of `CRUSH_BP_PER_BLOCK · width` plus the standard build lockout.
    3. **Plummet** — the cube drops the now-empty shaft at a tunable speed (collision-free; pair/player resolution skip crushing cubes) and the despawn pass reaps it at the bottom. No petrify — it fell to the void.

    The damage is **bound to the marked volume** (dealt at carve-time to whoever's in the column), which keeps the red-telegraph language honest: red = "leave this volume," the same rule the sphere blast follows, just a column instead of a sphere. The plummeting cube is feedback — the agent following its attack down the lane — not the damage source.

    `applyPlayerHit` was generalized to take an **absolute BP cost** (each source owns its own scaling) so the cube's `10·width` isn't yoked to the sphere's anchor.

    **Beam telegraph (done) — heat shimmer.** The locked lane reads as a column of heated air (`crush-beam-renderer.ts` + `shader/crush-beam.ts`). Refraction needs the finished frame as a texture, so it runs *after* the main pass as its own copy + pass: copy the canvas, then one full-screen triangle intersects each pixel's view ray with every beam column (slab test), clipped by scene depth. The length of heated air crossed drives both the refraction offset (rising two-octave value noise, sampled in beam-local coords on the beam's own clock) and the beam's color — so the column fades softly at its silhouette and where terrain cuts it, and works the same with the camera standing inside the lane. Terrain in front of the lane occludes it (depth-clipped, not X-ray). Noise is sampled no nearer than a minimum distance along the ray, so heat right around the camera still ripples finely instead of swelling across the whole screen; refracted samples that land on geometry in front of the column fall back to the unoffset pixel so foreground edges don't smear in. During the telegraph a light red tint (painted over the scene) and the shimmer both ramp with progress, so the column heats up as the carve nears. The carve itself is a **heat flash**: the beam switches from tint to added light, goes white-hot, and cools down a hot-metal color scale (white → yellow → orange → dull red → nothing) over a short window, with brightness falling as it cools and the glow roiling with the heat noise. The cooling curve is front-loaded so the white peak is a blink and the red tail lingers; ending in red closes the loop with the warning color. Standing in the lane when it fires flashes the whole screen for free, since the camera is inside the volume. The flash must finish before the plummet bottoms out and the cube is reaped. The copy + pass are skipped when no beam is live. `EntityManager.collectCrushBeams()` emits one beam per telegraph-phase cube straight from its `CrushState` column.

    **Heat scars (done) — glowing cut walls.** The carve leaves a record in `HeatScars` (`heat-scar.ts`), and the terrain shader adds emitted light near it (`shader/heat-scar.ts`). Decisions worth keeping:
    - **Its own list, not `CrushState`.** The cube is reaped when its plummet bottoms out, before the walls have cooled.
    - **Distance from the shaft's surface, not a cut-face test.** Walls sit at distance zero, the ground around the mouth picks up a rim, and blocks placed inside a hot shaft don't light up whole. It also means nothing changes in the mesher, the vertex format or block data. The cost is that terrain merely *beside* the lane heats too, which reads as radiant heat.
    - **Uneven cooling.** Every patch starts equally hot and falls away at its own rate by smooth noise, so walls break up rather than dimming as a sheet. Per-block variation was tried and rejected: cooling is exponential, so even a mild per-block rate difference opened hard seams along the block grid.
    - **Harmless, and dark rather than red.** Brightness falls faster than color cools. Red means "leave this volume", so lingering in it would be a false warning.
    - **Added in linear light before fog and tonemapping**, unlike the beam, so peaks roll off to white.

    Beams and scars are both drawn at the wrap image nearest the camera (`nearestWrapImage`); cubes are stored canonically, so ignoring wrap hides the telegraph from a player standing across the seam.

    **Still deferred:** coupling the carve depth to the rising-void floor, and the beam-blocker counterplay block (the carve already loops top-down to make halting it cheap).
- **Zone — not started.** Pick cells around the player to wall them in.

### Trait — Breacher

Implemented. `Trait.Breacher` changes locomotion feasibility without changing the cube's Role or target. When the greedy scorer selects a tip whose destination volume contains solid blocks, `tryTipCube` collects those cells as carve work. A climb also collects the cube-sized volume directly above the source—the space occupied at the midpoint of its 180-degree handspring. It clears the combined carve set to air in the same commit as any scaffold placement, sends one combined region-change notification, and starts the ordinary tip. There is no wind-up or separate smash state: terrain is traversable to this trait just like air, so the best-scoring destructive move may win even when a less-direct clear move exists.

This lets a Breacher + Crush cube climb toward its normal perch, bore into pillars or enclosed terrain when that route scores best, then execute the existing telegraph → carve → plummet payload unchanged. The trait is assigned only occasionally by the terrain-born spawner and can be forced through the enemy debug spawner.

**Prototype telegraph.** The entity shader now accepts a generic RGB tint plus blend strength instead of a red-only death scalar. Breachers carry a mild orange wash with a slow pulse; sphere deaths continue to use the same channel with their existing red ramp. This is intentionally identification-grade prototype art, not the final fiery treatment.

**Current scope:** all scored tip candidates may carve their cube-sized destination volume; climbs additionally carve the overhead midpoint volume. No block hardness or protected-block rule exists yet. The mutation remains two-phase with scaffold validation, and remeshing/flow-field invalidation stays batched once per move.

## Open questions (resolve per-phase, not up front)

- **Cube size.** Always 1 block, or scaled like spheres? 1 block is much simpler — navigation is grid-cell-based. Bigger cubes need multi-cell footprint reasoning. Default: 1 block, revisit if the design wants variety.
- **BP cost for cube-placed blocks.** Do cubes spend BP to scaffold? Free is simpler; costing BP creates a resource economy where the player can starve a cube by denying terrain.
- **Mid-tip collision.** Phase 3 decision. See options above.
- **Multiple cubes on the same path.** Two cubes wanting the same destination cell — first-come-first-served, or some negotiation? Probably ignore until it actually happens.
- **Cube-vs-cube collision.** Two stationary cubes occupying adjacent cells is fine. Two tipping cubes converging on the same cell — Phase 3/4 problem.

## Why this phasing

Phase 1 is bounded and visually verifiable on its own — proves the entity render pipeline handles non-spherical shapes without committing to any of the harder downstream decisions. Each subsequent phase keeps physics, animation, and AI as independent layers, so a half-built cube is always in a runnable state (it falls but doesn't move, then it tips but doesn't path, then it paths but doesn't climb). No phase requires the next to be functional.
