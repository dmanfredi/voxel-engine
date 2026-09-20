# Graphics integration history audit — 2026-09-20

Integration starts from main `69bad82`, with lighting-experiments `2c665ce` and common ancestor `5afd736`. Graphics decisions follow lighting-experiments; gameplay and terrain selection follow main. Uncommitted changes in the original checkouts are excluded. This records integration decisions, not a claim that browser validation has completed.

## Lighting history reviewed

All 19 branch commit messages and file lists were reviewed. Changes outside renderer/shader/debug/asset work were inspected for fixes worth retaining.

| Commit | Message / purpose | Integration decision |
| --- | --- | --- |
| `120b06b` | Somewhat working first pass for lighting | Carry graphics changes through their final branch form. |
| `3cf84c6` | Shadows that look decent, still popping in | Carry shadow work; do not adopt temporary planar terrain selection. |
| `34b0b38` | shadows fadding out, not looking great | Carry final shadow work, not intermediate tuning. |
| `1b1fc9d` | half decent shadows, much to work on | Carry graphics. Menger material also became dark marble independently on main. |
| `138bbf9` | vite fix and cooler terrain | Relative Vite base is a genuine deployment fix already present on main. Keep main terrain and pillar tuning. |
| `ba71f76` | AGENTS.md for codex | Preserve main's expanded guidance and refresh graphics sections; branch guidance predates later graphics work. |
| `9f172b4` | debug pipeline improvements | Carry graphics/debug improvements. Mesher edits here are whitespace only. |
| `d7822e4` | Add DPR-aware WebGPU canvas sizing | Carry display sizing fix. |
| `07cc3c6` | 4x MSAA toggle added, looks great! | Carry MSAA and adapt renderers added later on main. |
| `7b11f2c` | Tonemapping: Reinhard/ACES/AgX curves | Carry linear texture/output pipeline and final tonemap choices. |
| `a15d941` | Shared WGSL/helpers/mode tables; shadow culling | Carry refactor, including centralized world width and vertex stride. World width avoids terrain seam drift without changing current terrain. |
| `e82fd78` | 0.7 -> 0.8 | Carry final exposure tuning. |
| `5625950` | WIP for reflections fix | Carry final split sun-glint / sky-reflection model. |
| `5e27563` | tweaking block look and feel | Carry visual material tuning while preserving main gameplay hardness. |
| `2d56bcf` | Deleting unused assets, new marble texture, renaming kept assets | Carry replacement marble and asset naming; check references before accepting deletions. |
| `beb5e25` | Roughness-aware sky reflections | Carry material-driven reflection mips. |
| `7568bcc` | Linear ambient / sun / face-table terrain lighting | Carry final model; entity adoption remains deliberately deferred. |
| `d6a1dd4` | tidy up debug panel | Carry graphics organization while preserving main gameplay controls. |
| `2c665ce` | Stronger shadows | Carry final shadow tuning. |

No additional gameplay/physics bug fix was identified on the lighting branch. The noteworthy non-rendering fix (relative Vite base) is already on main; the width/stride refactors prevent duplicate constants drifting. Experimental startup spawns and terrain switches are not fixes.

## Terrain conflict decisions

Histories on both branches were read for all three resolved files.

- `src/block-builder.ts`: exactly main. Its history switches among testing generators; main's `394fb34` restores Menger plus pillars after earlier gameplay experiments. Keep its commented alternative jungle-gym import/call.
- `src/generators/menger-sky.ts`: main behavior, remove its unused `MARBLE` import. Main `394fb34` and lighting `1b1fc9d` independently select dark marble.
- `src/generators/pillars.ts`: main density and material choices remain unchanged. Main introduced pillars in `4aa9853`, adjusted material in `91d9608`, and reduced density in `864e4a5` and `394fb34`. Lighting `138bbf9` contains the same final generator; `a15d941` replaces hardcoded world width with `WORLD_WIDTH_CHUNKS * CHUNK_SIZE`. Keep that refactor.

## Documentation decisions

Main's `95caa51` expanded AGENTS guidance provides the structure. Main's newer CLAUDE history (`340a73a`, `4eff225`, `e703885`, `de96f33`, `b2499e2`, `69bad82`) adds flight-end growth, auto-step, double jump, entity projectile contacts, impact offset, and welding semantics that AGENTS had not caught up with. Preserve those details in synchronized AGENTS/CLAUDE guidance, together with main's subsystem links. Add graphics architecture from actual branch code and `notes/graphics-experiments.md`, not the stale lighting-branch AGENTS text.

The graphics experiment note remains a historical record. Its opening shortlist predates the implementations summarized in its status section.

## Renderer and material resolution

Both branches' file histories and relevant diffs were reviewed for main.ts, block.ts, debug.ts, entity-renderer.ts, and entity.ts. Main's mining hardness and solidity cache remain; lighting supplies all visual material values and the new Marble texture. Debug retains main's two panes, spawning hooks, growth/void readouts, Breacher selection, and X-ray while adding graphics controls. The redundant render callback is removed because the animation loop already redraws.

Entity tint uniforms and X-ray rendering remain, with 1x/4x variants. Main-only projectile, void, and crush renderers now use the sRGB target, matching sample counts, shared uniforms, and tonemapping. Authored gameplay colors decode from sRGB before shading/blending; translucent colors are tonemapped before premultiplication. Projectiles support diagnostic modes; void/crush overlays draw only in Final mode. Main's depth behavior and gameplay are preserved. Entity and projectile manager changes are limited to draw arguments.

Asset references were checked: active marble and brick imports use the new names. The core shadow, voxel shader, skybox, mipmap, render-config, lighting, and Marble asset match lighting-experiments exactly. No original checkout's uncommitted edits were copied.

## Validation

- Required `npx prettier --write "src/**/*.ts"` completed.
- Typecheck, production build, full ESLint, and diff whitespace checks passed.
- Browser startup rendered the integrated terrain, replacement Marble, sky, and gameplay UI.
- Exercised Final, AO, Lighting, and Albedo modes, plus 4x/off MSAA switches.
- Enabled live enemy spawning and X-ray while switching sample counts; no GPU/browser errors observed. Main's existing cube-tip-blocked gameplay warnings appeared.
- AST-normalized comparison of main.ts confirmed the gameplay tick, firing/building/placement helpers, chunk scheduling and region notifications are unchanged. Changed existing functions are main initialization, mesh GPU-resource creation, depth-target creation, and rendering.
- Independent integration diff review found no actionable regressions.

This is a rendering smoke test, not exhaustive gameplay or visual regression coverage. Dedicated hands-on checks of mining/build projectiles, crush telegraphs, wrapping/streaming shadows, and gameplay tint readability remain useful before adopting the branch as main.
