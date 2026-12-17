# dERP — local authoritative duel playground

A responsive, server-authoritative two-player foundation for a deeply unserious arena platformer. This build has animated, cursor-facing knights, solid platforms, and useful diagnostics. Explosions come later.

## Run it

Requires **Bun 1.4.0** and a desktop browser with WebGL2 and WebAssembly. Node 24+ is used by the Playwright test tooling; browser gameplay and the server do not depend on Node.

```sh
bun install --frozen-lockfile
bun run dev
```

Open **http://127.0.0.1:5173** in two windows. Click **Connect** in each, then click the arena to activate it. Move the mouse for full 360-degree aim and hold the primary mouse button to fire the unlimited automatic carbine. Local shots appear immediately; the server confirms projectile hits. Four unprotected hits eliminate a player, who respawns after two seconds with one second of protection. Firing ends protection. Release and press the mouse button again after respawning. A/D or Left/Right moves; Space jumps. Holding Space does not auto-jump. Click **Enable jets · resets both players** to enable the shared jet experiment, then hold either **Shift** key. Fuel lasts 45 simulation ticks (0.75 seconds); release both Shift keys while grounded to refill. Jets start disabled on server startup. A third connected player is rejected. Only the focused arena takes input.

`Disconnect` releases a seat. `Reconnect` creates a fresh anonymous identity. `Reset playground` resets both players through the server. Selecting a latency preset requests a new timing baseline. The debug ghost is an older authoritative pose, not an error measurement.

Stop with Ctrl+C; the supervisor stops both Bun and Vite. All listeners bind to `127.0.0.1`, and occupied ports fail instead of being changed silently. Do not add tunnels, port forwarding, public binds, or expose this unauthenticated development build online. For invited remote testers, use the separate [Debian VPS deployment](docs/DEPLOYMENT.md): built assets behind HTTPS/Basic auth, with administration exclusively through native Tailscale SSH.

Vite reloads browser changes. Restart `bun run dev` after changing server/shared simulation code, then reconnect the windows. The server intentionally does not use Bun watch mode: a startup failure must exit and clean up the other process.

## Model assets

`assets/blend/knight.blend` is the editable knight source. `assets/models/knight.glb` is its self-contained glTF 2.0 runtime export. Vite serves/copies only `assets/models` as public assets; `/knight.glb` loads once per page, before connection is enabled. Loading errors block admission and explain how to recover. Authoring `.blend` files are not shipped.

The export contains only the knight: one skinned mesh with 19 material primitives, a 49-joint skeleton, and embedded 4096² base-color, tangent-normal, and roughness atlases. Blender-only texture projection and procedural surface detail are baked into these textures; view-dependent shading becomes a static approximation. Studio cameras, lights, floor, archived geometry, and Mixamo reference rigs/actions are excluded. Coordinates use glTF's +Y-up convention; no optional compression decoder is required.

Animation clip names: `idle`, `jump`, `left strafe`, `left strafe walking`, `left turn 90`, `right strafe`, `right strafe walking`, `right turn 90`, `standard run`, and `walking`. The client selects idle, in-place run (reversed for backpedaling), and velocity-sampled flight from jump. Knights stay upright, turn immediately toward their own aim, and layer chest/head elevation after animation. Physics remains responsible for translation and the entire jump trajectory. Each player owns its skeleton, mixer, and material copies while geometry/textures are shared; dead poses freeze/dim and spawn protection adds cyan emission.

This is a full-detail export, not a gameplay performance pass: 1,255,956 triangles, 19 material draws per knight, and 81.4 MiB. It requires hardware-accelerated rendering for usable gameplay on the local verification machine; default headless Chromium's SwiftShader path stalls and triggers the existing synchronization guards. Geometry/texture optimization remains a separate asset change before deploying many simultaneous instances.

`assets/blend/knight-lowpoly.blend` is a separate editable low-poly variant, exported as `assets/models/knight-lowpoly.glb`. Blender's bind-space Collapse Decimate pass reduces it to 62,797 triangles (95% fewer), with an 18.1 MiB GLB. It retains the 49-joint rig, all ten animation clips with matching durations, nineteen material primitives, UVs/skin weights, and the three original 4096² texture atlases. The original assets and the client's `/knight.glb` selection are unchanged. The variant was re-imported in Blender to check animated deformation; idle/run/jump preview renders and verification records are under `artifacts/knight-lowpoly/`. Texture resolution and material draw count have not been reduced.

## Commands

| Command | Purpose |
| --- | --- |
| `bun run dev` | Bun server on 3001 + Vite on 5173 |
| `bun run check` | Strict TypeScript, package boundaries, unit and loopback integration tests |
| `bun run build` | Browser assets and a bundled Bun server in `dist/` |
| `bun run preview` | Built server on 3001 + browser preview on 4173 |
| `bun tools/vps-smoke.ts` | Protected remote HTTPS/WSS proof; requires deployment URL and Basic credentials |
| `bun run compat` | Bun Rapier restoration/replay fixture |
| `bun run test:e2e` | Built-preview workflows in Chromium, Firefox, and WebKit |
| `DERP_MODE=dev bun run test:e2e` | The same workflows against Vite development |
| `bun run replay` | Replay the built-in movement trace |
| `bun run replay:combat` | Replay the deterministic two-player projectile-lab trace |
| `bun run replay path/to/export.json` | Replay a trace or the trace inside a diagnostic export |
| `bun tools/timing.ts` | Reproduce the frozen/adaptive timing regression and save local evidence |
| `bun tools/analyze-timing.ts path/to/timing.jsonl` | Correlate soak commands and corrections without comparing clock origins |
| `bun tools/analyze-heap.ts path/to/file.heapsnapshot` | Summarize local V8 retained-object counts and self sizes |
| `bun run soak` | 30 minutes, two isolated Chromium clients, movement/reset/rejoin cycles |
| `bun run soak 1800 --jets --profile-memory` | Full jet acceptance run with held-thrust cycles and retained-memory profiling |
| `bun run soak 1800 --jets --carbine --profile-memory` | Full carbine acceptance run with deterministic aim/fire/reset/rejoin cycles |
| `bun run soak 1800 --jets --carbine --duel --profile-memory` | Full duel run with eliminations and respawns |
| `bun run soak 1800 --profile-memory` | Soak plus retained Chromium heap/DOM samples and local heap snapshots |
| `bun run soak 60` | Short harness rehearsal; not the acceptance soak |

Before browser testing:

```sh
bunx playwright install chromium firefox webkit
bun run build
bun run test:e2e
```

Linux CI may need `bunx playwright install --with-deps chromium firefox webkit`. Browser tests and the soak start/stop their own servers, so close existing dev/preview sessions first. Run checks sequentially with the soak when they need its fixed ports. Ordinary integration tests use ephemeral loopback ports.

On a Linux host with working hardware EGL/OpenGL ES, opt into native GPU rendering for Chromium verification with `DERP_CHROMIUM_GPU=1 bunx playwright test --project=chromium` or `DERP_CHROMIUM_GPU=1 bun run soak 60 --jets --carbine --duel`. The opt-in sets ANGLE GLES flags; it does not reduce the model, mock loading, or relax gameplay/resource gates. Firefox/WebKit retain their normal graphics selection. Browser cases allow real asset startup up to 120 seconds and report loading failures directly.

## What is authoritative?

The server owns movement, aim, carbine cadence, projectile spawn/motion/collision, health, death, respawn, protection, jet rules/fuel, player identities, admission, and reset. Clients send one movement/jump/thrust/aim/fire intent for a target server tick, never a position, health, damage, or a client-selected delta-time. Simulation runs at 60 Hz and full snapshots at 20 Hz. Missing commands neutralize movement, jump, thrust, and fire while preserving the last authoritative aim. Late input cannot create a later shot.

Local prediction uses exactly the same simulation code. A snapshot after tick T retires all input through T; the client restores the complete authoritative state and replays subsequent inputs. Position and aim errors are compared at the same tick. Remote players use position and shortest-arc aim interpolation with 100 ms extra buffering beyond estimated transit. Positions and collisions are X/Y only; rendered depth and direction indicators are cosmetic.

Blur/visibility loss clears input, pending prediction and buffered jump intent, and suspends commands. Focus restoration, long frame gaps, resets, and timing overruns obtain fresh baselines. Connection replacement invalidates delayed callbacks. There is no account continuity or reconnect reservation.

## Measurements and limitations

Use **Export diagnostics** to download a bounded local JSON record with timing samples, combat/event counters, environment details, and a replayable pending-input trace. It includes health/life state, projectile/effect resource counts, message-byte maxima, carbine cooldown, aim corrections, room generation/event cursor, room rules, jet state, input outcomes, and correlated timing records. Player traces require version 6 / content `playground-7`; the separate room replay uses `duel-lab-1`. Records stay local.

Generated test reports and screenshots are under `artifacts/`; each soak writes `report.json`, `timing.jsonl`, screenshots and its log into a unique `artifacts/<build>-soak-<seconds>s-<timestamp>/` directory; Playwright failures also keep traces in `test-results/`. The soak checks queue/entity bounds, error counts, correction and traffic budgets, and post-warm-up memory. Its 32 MiB median-growth alarm is an investigation trigger, not a proof that every leak is absent. Inspect the time series as well as the pass/fail result.

The earlier jump-forgiveness soak exceeded the correction budget (0.1333-unit p95 versus <0.08). The first timing prerequisite build still exceeded that budget. The timestamp-based clock fix now passes both browser matrices and the full 30-minute soak; retained-memory profiling found no accumulating gameplay resources. The fuel-limited jet experiment passed its automated acceptance and has been retained as the current traversal rule. The authoritative aim, carbine, and duel slices pass their automated replay, three-engine browser, and soak gates; their human playtests remain pending in `docs/PLAYTEST.md` and `docs/VALIDATION.md`.

Two headless test browsers verify behavior and resource trends, not representative GPU performance or simultaneous human fun. Playwright WebKit is not real Safari. Read `docs/VALIDATION.md` for what was actually run and what remains unverified.

The Rapier compatibility build embeds WASM and produces a bundle-size advisory (approximately 1 MB compressed for the initial client code). The separately loaded 81.4 MiB knight means total cold transfer now exceeds IDEA's initial 10 MB hypothesis. Real-device loading and GPU performance still need measurement.

## Project boundaries

- Browser app: rendering, DOM UI, input, prediction, interpolation, diagnostics.
- Bun app: validated WebSocket transport, bounded admission, authoritative room and scheduler.
- Shared simulation: canonical room, kinematic movement, state restoration and replay; no DOM/network/server imports.
- Shared protocol: versions, runtime message validators, limits and measurement helpers.

No scoring, ammo, reloads, weapon switching, account authentication, lobbies, database, or external art/audio is included. Private VPS deployment tooling adds a shared Basic-auth perimeter, not player identity or production hosting. This duel remains an authority lab, not a complete match system. The Colyseus comparison, full Rapier terrain sweep, and auth/provider/database compatibility investigation remain deferred.

A Git repository and remote are configured. The CI workflow is provided; remote CI for this change has not been run or verified.

Further reading: [protocol contract](docs/PROTOCOL.md), [implementation decisions](docs/DECISIONS.md), [validation evidence](docs/VALIDATION.md), and [first human playtest](docs/PLAYTEST.md).
