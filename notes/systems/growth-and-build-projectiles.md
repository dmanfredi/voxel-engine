# Growth & Build Projectiles

Building is a projectile, not a placement. RMB launches a bolt; what it hits
determines the structure, and that structure lays itself down over time. The
reasoning behind the switch is in `../sessions/session-2026-08-18-build-pivot.md`.

Two properties drive everything here:

- **Construction is relational.** A plan takes the world as an argument — a span
  is defined by the gap it crosses, not by a shape picked in advance. Predefined
  shapes ignore the world, which is why they all came out as interchangeable
  blobs.
- **Construction is a process.** Cells land at a rate, so a build can be
  interrupted, outrun, or run dry partway. An instant stamp carries no risk; a
  span racing toward you while something closes is a gamble.

## The split

- **`GrowthProfile`** — frozen per build type, held by a Tool.
- **`GrowthPlanner`** — pure function from impact to an ordered cell list. *All*
  variation between build types lives here. A bridge is a line, a cage a shell,
  a column a stack; the manager never learns which. New build type = new
  planner and nothing else.
- **`Growth`** — the live instance. Pure data.

Planner output is ordered because order *is* placement order. Growing from the
impact back toward the player means running dry leaves the far end built and
the near end missing — a finished span you can't reach. That waste is the
intended cost of overreaching.

## Decisions worth not relitigating

**Plans are computed once, never revised.** The world can change under a long
span; the per-cell placement check absorbs that. Re-planning would mean routing,
and routing is the thing being deliberately avoided.

**No routing, no slope cap.** Cells land where there's room and are skipped
where there isn't. Easier for a player to read than a span that bends around
obstacles for reasons only the code knows.

**The manager never sees GameState.** Affordability arrives as a callback. The
point isn't the callback — it's that "the source is the player" must not get
baked in. Enemy-fired builds are coming, and that assumption is the expensive
thing to unpick later, not the type of the source field.

**Notification is batched per frame, not per cell.** Remeshing and flow-field
invalidation both fan out hard; at growth rates, per-cell thrashes them.

**Spans anchor to the block *supporting* the player, not the cell their feet
occupy.** A bridge is a floor, so the deck has to arrive level with whatever
you're standing on. Fired mid-fall, this is also what catches you.

**Lines are face-connected.** A cheaper diagonal line meets only at edges and
you drop through the joints.

**Whether a build needs something to build against is the structure's
question, not the bolt's.** A span has two endpoints and produces nothing
fired into open air; a freestanding shape doesn't care and plants itself
wherever the flight ran out. Same bolt, different plan, different answer — so
the flag sits with the plan. It also means flight time doubles as throw range
for anything freestanding, which is the dial that keeps long-range placement
honest.

## Welding

A growth cell that lands inside a sphere traps it instead of skipping it. The
sphere stops pursuing, stops running physics, and stops obstructing placement —
so the rest of the plan closes over it rather than leaving a sphere-shaped hole.
This is the counter to spheres, and it is deliberately not a damage system: the
player aims a structure, and neutralising the enemy is a consequence of the
structure landing.

**Projectiles reach the sphere by extending one question, not by gaining a
collision system.** The sub-step loop already asks whether a cell is solid; an
entity-occupied cell now answers yes. A mine bolt stops there (it carries no
answer for something it cannot consume, so it terminates after that sweep lands,
keeping the terrain it had already reached); a build bolt takes it as its impact
site, and because the site is expressed as a voxel cell, the impact normal and
the whole `ImpactContext` need no new shape.

**The build site is reported one cell deeper along travel than the struck
cell.** Planners seat themselves clear of the impact cell because terrain
*fills* it, and burying a layer would quietly deliver less structure than the
name promises. An entity occupies its cell without filling it, so that
reasoning inverts: unshifted, a structure stops dead against the enemy and grows
into empty space in front of it — the same wrap-around failure the welding rule
exists to remove, displaced by one cell. Shifting puts the struck cell *inside*
the plan, and since that cell is entity-occupied by the very selection that
chose it, at least one placed cell always lands in the sphere. For the cube
planner the shift moves its far layer exactly onto the struck cell, so the weld
is guaranteed by construction rather than by geometry working out.

This is also why nothing welds on projectile impact. Growing into the shape is
what welds; there is one path, so a planner written later inherits the mechanic
for free and there is no second rule to keep in agreement with the first.

**Any contact is enough — there is no coverage threshold.** The obvious design
is to measure how much of the sphere got covered and trap past some fraction,
which needs a per-growth overlap tally and a tuning constant, and still can't
tell a lid resting on top from a shell closing around. None of it is worth
building, for two reasons. A sphere welded by a single grazing cell is still
welded *into terrain* — floating is native here, so a sphere stuck under a lone
slab reads as part of the build rather than as a bug. And the mechanic pays for
itself: a welded sphere still runs its no-path timer and still detonates, so
whatever caught it eats the crater. Trapping one by accident already costs
something, which is the balancing a threshold would otherwise have to do.

**No new lifecycle.** Welding schedules nothing. Dropping out of the AI pass
leaves `hasPath` false, and the existing despawn path turns that into the
ordinary telegraphed detonation — the red ramp and the blast are machinery that
was already there, and the blue weld flash is a one-shot riding the same tint
channel. The flash fires on the catch and is gone well before the ramp starts:
holding the blue would put a second persistent tint in front of the one that
actually warns you. The one thing to know is that
the blast bubble outranks the no-path timer in the despawn condition order, so
a sphere welded close to the player arms on proximity almost immediately.
Trapping is a ranged play; it is not a panic button at arm's length.

**Welding affects movement and nothing else.** A welded sphere is not a
different kind of object; it is the same enemy with its movement removed. It
still stops projectiles, still collides with other spheres, still refuses
placement through `tryPlaceBlock`, and still registers player contact — which
cuts its fuse, so walking into one detonates it. Concretely `trapped` means four
things, all about motion: pursuit is skipped (leaving `hasPath` false, which is
what arms the countdown), velocity is pinned to zero, voxel resolution is
skipped, and mass becomes infinite.

That third one is the only non-obvious member. Zero velocity is not enough,
because voxel resolution resolves *overlap* rather than motion — left on, it
would eject a welded sphere from the very blocks holding it. The fourth exists
so pair collision pushes the other sphere instead: the resolver is inverse-mass
throughout, so infinite mass falls out without touching it. Two welded spheres
in contact would sum to zero inverse mass, so the resolver bails on that case.

The player is the one place this is still incomplete. Sphere-vs-player
depenetration moves the *sphere*, never the player, so a welded sphere registers
contact but does not physically block you. Making spheres solid to the player
needs a player-vs-sphere pass mirroring the cube one, and it is really a
question about every sphere rather than welded ones — welding only made the gap
visible. Deferred.

## Deferred

- No cancellation, no re-planning, no cap on concurrent growths.
- Welding is sphere-only, and only from growths. Instant `BuildProfile`
  placement and auto-scaffold still route through `tryPlaceBlock`, which
  dodges enemies as before.
- Cells appear instantly. `../proposals/cube-tip-placement-animation.md`
  describes the settling animation that would plug in here.
