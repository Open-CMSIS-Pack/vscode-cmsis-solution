# DualCore solution loading on Windows, 2026-12-08

Opening a project source file from the CMSIS tree took a median of 3.520 s after
the change, down from 4.628 s. The one-second file watcher debounce was on the
startup path even when the workspace was idle. Starting discovery as soon as
extension activation finishes lets VS Code render the existing build information
while the CMSIS tools initialize.

## Fixture and procedure

- Baseline extension commit `fb5f3d9690ea1c1750645167fad2df69896b9787`.
  Both builds used `npm run build` in the same checkout.
- Opened the existing `csolution-examples` folder directly. Its saved selection
  was `DualCore/HelloWorld.csolution.yml`, target `FRDM-K32L3A6`, Debug on both
  cores. The fixture was at `02f71b2` with pre-existing local solution and cm0plus
  project changes. Generated files and the installed pack cache were reused.
- Windows, VS Code 1.149.0, Node 22.23.2, npm 10.9.8, Playwright 1.62.1,
  Arm Environment Manager 1.26.0 and bundled csolution 2.16.1+p4-g26898ee3.
  A pack preflight reported zero missing packs. Set `cmsis-csolution.downloadPacks`
  to false in each test profile. The Arm Tools logs confirmed the artifacts were
  already installed in every baseline and final run.
- Launched installed VS Code from Playwright with the development extension,
  Arm Environment Manager and a fresh temporary user-data directory per run.
  Disabled other installed extensions, updates, welcome screens and workspace
  trust prompts for the test. The first untimed UI probe confirmed both projects
  and their component groups (21 on cm0plus, 20 on cm4).
- Started a monotonic timer immediately before launching VS Code. Selected the
  CMSIS view, checked both project rows, expanded the projects and their
  Application groups as needed, opened `hello_world_core0.c` from the tree,
  and waited for its editor tab. This exercises tree navigation and file opening.
- Captured the extension's existing RPC request and response logs, including the
  method, arguments, elapsed time and success. Kept each window open another
  ten seconds to observe conversion and follow-up work. A later checkpoint
  below requires both the file-open interaction and successful variable queries
  for both projects. The final column records when the extension queued cbuild
  setup, which is a later milestone than tree interaction.

The accompanying local evidence bundle contains the Playwright driver, the
per-run event and RPC traces, the summary script and the separate conversion
probe. To repeat a batch on this machine, place its scripts under
`.vscode-test/load-perf/` in the extension checkout, build the revision being
tested, then run the following commands from the checkout root. Use a distinct
label for each revision to retain each batch.

```powershell
npm run build
node .vscode-test/load-perf/run.cjs repeat 5
node .vscode-test/load-perf/summary.cjs repeat
```

## Results

Each cell is milliseconds since process launch, except for the RPC count.
Five consecutive fresh launches per build used the same driver on one machine
with warm filesystem caches. Run numbers identify launch order within each batch.

| Build | Run | Project rows visible | File open | File open and both variable results | Setup queued | RPC calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline | 1 | 4342 | 4748 | 4748 | 5545 | 14 |
| Baseline | 2 | 4278 | 4628 | 4646 | 5947 | 14 |
| Baseline | 3 | 3933 | 4246 | 4324 | 5449 | 14 |
| Baseline | 4 | 4206 | 4495 | 4495 | 5338 | 14 |
| Baseline | 5 | 4256 | 4633 | 4633 | 5473 | 14 |
| Final | 1 | 3126 | 3528 | 3960 | 5117 | 14 |
| Final | 2 | 3085 | 3415 | 3854 | 5215 | 17 |
| Final | 3 | 3407 | 3703 | 3865 | 5234 | 17 |
| Final | 4 | 3081 | 3520 | 3970 | 5251 | 14 |
| Final | 5 | 3224 | 3509 | 3989 | 5160 | 14 |
| **Baseline median** | | **4256** | **4628** | **4633** | **5473** | **14** |
| **Final median** | | **3126** | **3520** | **3960** | **5215** | **14** |

Median time to the project rows fell 26.6%, file opening improved 23.9%, and
file opening with both variable results improved 14.5%. Every final run beat
every baseline run on each of these three checkpoints. The later setup request
improved 4.7%. The measurements include VS Code startup and UI automation.
They cover a locally configured DualCore workspace with existing build outputs.

## Investigation and decisions

1. All baseline traces showed one pack initialization and two sets of solution,
   device, board and context queries, with conversion between the sets. Before
   editing, the median interval from the extension's activation-complete message
   to file opening was 1728 ms. Inspection showed the activation callback
   requested discovery through the 1000 ms file watcher timer.
2. Tried immediate discovery on activation, consuming any pending watcher scan.
   File opening took 3417, 3714, 3895, 3510 and 3657 ms. The traces exposed
   an ordering fault in all five runs. The daemon received LoadSolution before
   LoadPacks finished, and the subsequent GetVariables failed for both cores.
   The early tree could open files from disk while its variable data was incomplete.
3. Kept the immediate disk discovery. Made LoadSolution wait on the client's
   existing pack initialization promise, sharing the readiness logic already
   used by GetPacksInfo. All RPC responses succeeded in the five final runs.
   The median activation-complete to file-open interval fell to 724 ms.
4. Checked the repeated LoadSolution directly from a client using the same tool
   and fixture. GetVariables returned 14 cm4 variables before conversion. After
   a successful ConvertSolution, the same query failed because a valid solution
   had to be loaded. Sending LoadSolution restored all 14. The first load serves
   the early tree, and the second restores context after conversion. This
   observation rules out simply deleting the second load. The median device
   and board query durations in the baseline were about 1 ms each.
5. Two final runs also issued Shutdown, GetVersion and LoadPacks during tool
   activation. The existing environment-change handler requests a daemon restart
   before conversion in that case. Both runs are included. Establishing whether
   the new daemon could safely reuse the old environment requires comparing the
   actual environments. The tree interaction completed before that restart in
   those runs. The benchmark does not support removing the restart.

## Verification

Both production builds completed with webpack warnings for the existing dynamic
dependency and bundle sizes. TypeScript, ESLint, formatting, copyright and
diff checks passed. The four focused Jest suites passed all 169 tests, including
coverage for an activation with a pending watcher notification and a solution
load requested while pack initialization is pending.

The full `npm test -- --silent` run passed all 304 shared-package tests and
3512 of 3513 extension tests. The failing case, `Generate draft project tree
view data`, generates random draft fixtures and exercises the example picker.
All 20 tests in its suite passed on an immediate standalone rerun with the
same source. The full run therefore had one failure, despite a passing rerun
and a successful production build.
