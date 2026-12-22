/**
 * Copyright 2026 Arm Limited
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

# CMSIS Solution Extension API

This API provides other VSCode extensions access to a subset of functionality implemented by the CMSIS Solution
Extension, such as querying available boards, devices, and project drafts, as well as creating new solutions and
triggering build tasks.

Example for getting access to the API v2 from another extension:

```typescript
import type { CsolutionExtension } from '@arm-software/vscode-cmsis-csolution';
const csolutionExtension = vscode.extensions.getExtension<CsolutionExtension>('Arm.cmsis-csolution');
if (csolutionExtension) {
    const api = (await csolutionExtension.activate()).getApi(2);
    // use api calls as described below
}
```

## Asynchronous API Methods and Error Handling

Asynchronous API methods return a `Promise` that resolves when the operation completes
and rejects if it fails, subject to the method-specific behavior documented below.
This follows standard JavaScript/TypeScript conventions and the asynchronous patterns
used by the VS Code API.

Consumers should handle rejected Promises using `try/catch` with `await`, `.catch()`,
or by propagating the rejection to a higher-level error handler. It is not necessary
to catch errors at every API call, but all rejections should eventually be handled
to avoid unhandled Promise rejections. Error handlers should not silently discard
failures; consumers decide how to report or recover from them.

A resolved Promise does not always mean that every requested action succeeded.
For example, `installPacks` returns per-pack failure or cancellation statuses, and
pack catalog queries can return partial results when a source fails. Consumers
should also check returned statuses and the documented limitations of each method.

## API version 3 (in development)

V3 is available through `getApi(3)`. It retains `getBoards`, `getDevices`,
`getDraftProjects`, `createNewSolution`, and `build` with their V2 behavior.
V2 is unchanged; the additional methods below are available only in V3.

### Target documents

`getDocuments()` reads the active target's device, board and core documentation from the
inventory. It returns an empty list when no solution is loaded. Supply `{ device, board, cores }`
to query explicitly using the full hardware names. Each result carries its `parent` and
`name` and can be passed directly to the other document methods. Equal titles and
filenames can appear more than once. Only identical URLs (including query and
fragment) or equal normalized local paths are combined in the results.

Use `{ solution: 'active' }` as the target or parent to list or add documents for the
active solution. Pass the returned document to `removeDocument` to remove its entry and
managed copy. The solution's inventory and managed copies live under its `.cmsis/`
directory. A query returns an empty list when no solution is active. Adding or removing
a solution document requires an active solution. Fetch fresh document keys after
switching solutions.

```typescript
const manual = await api.addDocument({ device: 'NXP::LPC4300' }, pdfUrl, { format: 'pdf' });
const copy = await api.downloadDocument(manual);
const localPath = copy.path;
```

`addDocument` registers a URL or copies a local file. Re-adding an entry makes it a user
document and updates the supplied metadata. Use `format: 'pdf'` for a direct PDF URL
without a filename extension. User-added Arm documentation under `{ common: 'arm-docs' }`
appears for all targets. A download reuses the local copy by default. Pass `overwrite: true`
to refresh it. The initiating caller can set `timeoutMs`, `maxBytes`, and `onProgress`.

Use the returned `folder` for derived files. A board or device document's relative
folder depends on its parent and source and is independent of registration order.
For a local addition, `name` identifies the registration and `path` points to the
inventory copy. You can move or delete the original after copying. The folder key
uses the path relative to the pack root or home directory when possible, otherwise
the normalized absolute path. Workspace names have no effect.

For a manual behind a login, register its landing page and call
`await api.requestDocument(manual, { reason: 'Read the register map' })`. The user can
open the page and select the downloaded file. The promise returns the document with its
local path. Dismissing the prompt rejects with `error.kind === 'cancelled'` and leaves
the request visible in the CMSIS view. `clearDocumentRequest` clears the mark.
`importDocument(manual, localPath)` associates an existing file with the same URL.
Omitting the path opens the file picker.

To record a request without waiting for the user, set `prompt` to `false`.

```typescript
const result = await api.requestDocument(manual, {
    reason: 'Read the register map',
    prompt: false,
});
```

This returns an available local copy immediately or saves the request and returns
its `requested` details without opening a dialog, browser or file picker. Subscribe
to `onDidChangeDocuments` and query `getDocuments` again to observe completion.
A successful download or import clears the request. Omitting `prompt` or setting
it to `true` keeps the interactive behavior.

`removeLocalCopy` deletes the managed copy and its derived files and retains the reference.
`removeDocument` deletes a user entry and its managed folder. Subscribe to
`onDidChangeDocuments` for inventory and copy updates. An event without `documents`
indicates a full refresh. `onDidChangeActiveTarget` signals when to query the active
target again.

### Start a debugger

`await api.loadAndDebug()` starts the active launch configuration. `await api.attachDebugger()`
uses the active attach configuration instead. Both wait for any in-progress configuration
update and then for VS Code's startup decision. They resolve to `true` when VS Code starts
debugging, or `false` when startup fails. If the workspace folder or the applicable configuration
is missing, they resolve to `false` without requesting a session. The result describes startup,
not how long the session runs or how it ends.

### Await a build result

`build()` returns the same VS Code `TaskExecution` as V2. Use `getBuildResult()` to
await completion and read the captured output of that execution:

```typescript
const api = extension.getApi(3);
const execution = await api.build({ rebuild: true });
// execution.terminate() uses the existing VS Code task cancellation mechanism.
const { exitCode, output } = await api.getBuildResult(execution);
console.log(execution.task.name, exitCode, output);
if (exitCode !== 0) {
    // Failed, skipped, cancelled, or unavailable: do not assume success.
}
```

Capture starts automatically for all tasks executed through the CMSIS Solution build
provider, including UI commands, V2/V3 API calls, setup tasks, and resolved CMSIS build tasks
from `tasks.json`. A handle obtained from VS Code task events can also be passed to
`getBuildResult()`, including after the build finishes and through another V3 API instance.
This does not cover arbitrary shell tasks or external `cbuild` processes.

The result captures combined output exactly as emitted to the terminal, including warnings
on successful builds and terminal formatting. Output verbosity follows the existing build
settings. It uses the existing task runner and toolbox queue; no diagnostic command is run.
The runner binds an implicit solution and target before entering that queue, so subsequent
selection changes do not change which context is built or receives the cached result.
On cancellation, the result waits for the runner to finish and includes its final output,
even if VS Code has already closed the task terminal.

`exitCode` is the runner's code (including negative toolbox error codes), or `undefined` when
the task is skipped or ends without an available code. Cancellation never reports a zero
code as success. A failure to start VS Code task execution rejects `build()`; a runner startup
exception produces an undefined code and the error emitted to the terminal.

`getBuildResult(execution)` returns the same promise on repeated calls. It rejects executions with
no capture, including builds from before result capture was active. Capture is associated
with the actual execution handle, rather than a task name or the latest build. The shared
provider stores results in a WeakMap: output stays in memory while the execution handle
remains reachable, and garbage collection timing is not guaranteed. Holding the returned
promise also retains its result.

Without an argument, `getBuildResult()` returns the latest completed build for the active
loaded solution and target, or `undefined` if none was observed. It does not wait for a
running build. Clean and setup tasks are excluded from this lookup; explicit handle lookup
still works for them.

```typescript
const latest = await api.getBuildResult();
const lastBuildSucceeded = latest?.exitCode === 0;
```

Latest means most recently completed, including failures, cancellation, and unavailable
exit codes. A newer failure replaces an older success. This is historical information:
changes to sources, configuration, dependencies, or artifacts can make a successful build
out of date. The provider retains one latest result per observed solution/target until it
is replaced or the provider is disposed; these cached results outlive their execution handles.

### Await a managed pyOCD task result

Use API V3 `getPyocdTaskResult(execution)` to retrieve the result of a managed
**CMSIS Load** or **CMSIS Run** task (`cmsis-csolution.pyocd`). Get the execution
handle from a VS Code task event or `executeTask()`. For **CMSIS Load+Run**, use
each child’s handle.

```typescript
const execution = await vscode.tasks.executeTask(managedLoadTask);
const result = await api.getPyocdTaskResult(execution);
console.log(result.exitCode, result.output);
```

Capture starts automatically and continues if the terminal UI closes. The promise
resolves when the task finishes. Repeated lookups return the same promise while
the result is retained, including across API V3 instances.

- **`exitCode?: number`** reports `130` for stopped tasks, even if pyOCD exits
  with `0`. It can be unavailable if the execution ends before capture starts.
- **`output: string`** includes stdout, stderr, warnings, and extension or helper
  diagnostics in the order received, with the same formatting as the terminal.

The provider keeps the last **256 Ki UTF-16 code units** per execution and retains
active executions plus the **20 most recently completed results** in memory.
Truncated results start with `[Earlier pyOCD output truncated]\r\n`. Terminal
forwarding continues independently. Lookups for unknown, unsupported, or evicted
handles reject. Promises already returned remain valid after eviction.

During cancellation, output streams have up to **two seconds** to close after
process exit. On Windows, the **six-second deadline from Stop** caps this wait if
the helper has already exited. The helper also bounds its own wait for pyOCD’s
output streams. If forced termination is attempted, the task allows up to **two
more seconds** for output, even if no `exit` event arrives. If a deadline
expires, the result preserves the output received so far and includes a
diagnostic.

### Solution and Hardware Getters

```typescript
const api = (await csolutionExtension.activate()).getApi(3);
const solutionFile = await api.getSolutionFile();
const activeTarget = await api.getActiveTarget();
const deviceName = await api.getDeviceName();
const boardName = await api.getBoardName();
const dfpName = await api.getDfpName();
const bspName = await api.getBspName();
const dfpPath = await api.getDfpPath();
const bspPath = await api.getBspPath();
const packRootPath = await api.getPackRootPath();
const cbuildRunFile = await api.getCbuildRunFile();
```

These no-argument getters return promises and delegate to the corresponding
`cmsis-csolution.<method>` commands, except `getActiveTarget`, which delegates to
`cmsis-csolution.getActiveTargetSet`. They are headless and non-interactive: they do
not prompt, open views, select or load solutions, build, install packs or generate
files. Command failures reject the returned promise.

| Method | Result | When unavailable |
| --- | --- | --- |
| `getSolutionFile` | Absolute path of the selected solution file | `undefined` |
| `getActiveTarget` | Loaded solution's active target type, with `@set` when named | `''` |
| `getDeviceName` | Loaded solution's device name | `''` |
| `getBoardName` | Loaded solution's board name | `''` |
| `getDfpName` | Loaded solution's device family pack ID | `''` |
| `getBspName` | Loaded solution's board support pack ID | `''` |
| `getDfpPath` | Device family pack path, expanding `${CMSIS_PACK_ROOT}` | `'<not found>'` |
| `getBspPath` | Board support pack path, expanding `${CMSIS_PACK_ROOT}` | `'<not found>'` |
| `getPackRootPath` | Current CMSIS pack root path; no solution required | Uses the existing pack-root fallback |
| `getCbuildRunFile` | Loaded solution's cbuild-run file path; does not generate or check the file | `''` |

### Activate or Deactivate a Solution

```typescript
await api.activateSolution('C:\\workspace\\App.csolution.yml');
const solutionFile = await api.getSolutionFile();
await api.deactivateSolution();
```

`activateSolution(solutionPath: string): Promise<void>` and
`deactivateSolution(): Promise<void>` delegate directly to the existing
`cmsis-csolution.activateSolution` and `cmsis-csolution.deactivateSolution`
commands. Command failures reject the returned promise; these wrappers do not
add validation or change command behavior.

Activation accepts a solution file path or a directory containing a solution in
the current workspace. It does not open a workspace or new window. Input that
cannot be matched to a discovered workspace solution can show the existing
solution picker; cancellation leaves selection unchanged. Filesystem errors can
reject instead. Callers seeking non-interactive activation should pass a known
workspace solution file path.

The promises resolve when the command completes selection or clears selection,
not when asynchronous solution loading, unloading or conversion finishes.
Repeating activation of the already-active solution does not force a reload.
Deactivation is also safe when no solution is selected. Neither method is
available through V2.

### List and Select Targets

```typescript
const targets = await api.getTargets();
await api.setActiveTarget('Board@Debug');
await api.setActiveTarget('Board'); // Select the existing unnamed/default set.
```

`getTargets(): Promise<string[]>` lists all available targets in the loaded
solution as `<target-type>[@<target-set>]`, in target-type and target-set declaration
order. Named sets include the suffix (for example `Board@Debug`); unnamed sets
return only the target type (for example `Board`). It returns `[]` when no solution
is loaded or there are no targets. This V3-only query reads the current solution
model without changing selection, loading a solution, generating files or running
a command. Each call returns a new array.

`setActiveTarget(activeTarget: string): Promise<void>` accepts the format
`<target-type>[@<target-set>]` returned by `getActiveTarget`. The target type is
required; the optional `@<target-set>` suffix selects a named target set, for
example `Board@Debug`. A bare target type, for example `Board`, selects its
unnamed set; it rejects if that target has no unnamed set. Names are exact and
case-sensitive. The method only selects existing targets and sets; it does not
create them or open an editor.

The method requires a loaded solution. Empty or malformed names, unknown target
sets, settings-file errors and refresh failures reject the promise. It persists
selection in the existing CMSIS settings file, preserving unrelated settings,
updates the loaded solution's selection, then awaits the existing refresh command.
The command reloads solution files and requests build-information conversion;
conversion itself can finish after this method resolves. If refresh fails, the
selection remains persisted. Settings-file failures may also be reported by the
extension's standard file-error reporter.

### Clangd Context

```typescript
const current = await api.getClangdContext();
// { projectFile: 'C:\\workspace\\App\\App.cproject.yml',
//   context: 'App.Debug+Board',
//   compileCommandsDir: 'C:\\workspace\\out\\App\\Board\\Debug' }
await api.setClangdContext('C:\\workspace\\Other\\Other.cproject.yml');
```

`getClangdContext(): Promise<CsolutionApiV3.ClangdContext | undefined>` returns the
loaded solution's active clangd context (`projectFile`, `context`, and absolute
`compileCommandsDir`), or `undefined` when no solution is loaded, no clangd context
is set, or `cmsis-csolution.generateClangSetup` is `false`.

`setClangdContext(projectFile: string): Promise<void>` activates clangd information
for the matching project file (`*.cproject.yml`, absolute or relative to the solution
directory) in the loaded solution, writes the clangd configuration, and runs
`clangd.restart` when registered. The promise does not wait for the language client
or for the index. It rejects when `projectFile` is empty or does not match an active
context, when no solution is loaded, or when `generateClangSetup` is `false`.

### Convert the Loaded Solution

```typescript
const result = await api.convertSolution({ updateRte: false });
if (!result.success) {
    console.error(result.logMessages.errors, result.toolsOutputMessages);
}
```

`convertSolution(options?: { updateRte?: boolean }): Promise<CsolutionApiV3.ConvertResult>`
converts the loaded solution's active target set and waits for completion.
`updateRte` defaults to `false`. The method returns the existing conversion
completion payload: `success`, `severity`, `detection`, `logMessages` (with
`success`, `errors`, `warnings`, and `info`), and `toolsOutputMessages`.
`detection` indicates that compiler selection or layer configuration is needed.
Normal conversion failures resolve with `success: false`; a missing loaded
solution or an unexpected RPC/tool exception rejects the promise.

API conversions share the converter's mutex with event-driven conversions, but
neither emit conversion-completed/configuration-ready events nor open the
Configure Solution dialog. They do not refresh the loaded solution model or its
Problems view. Existing event-driven conversions retain their event behavior.
The existing conversion pipeline still writes to the output channel and downloads
missing packs when enabled in extension settings; tool setup can show its usual
notifications.

### Install Packs

```typescript
const results = await api.installPacks({
    packs: ['ARM::CMSIS@6.1.0', 'Keil::MDK-Middleware'],
    approved: true,
});
```

Pack IDs use `vendor::name` or `vendor::name@version`; omitting the version
installs the latest available version. This API does not prompt for approval: the caller
must obtain user approval before passing `approved: true`. The extension does
not show an approval dialog and uses the existing pack-install command for each
approved pack. Tooling failures can still display setup warnings, for example when
`cpackget` cannot be launched because it is missing. These notifications do not
replace the per-pack `failed` result returned to the caller.
The `approved` boolean is required by the TypeScript API; at runtime
only the literal value `true` permits installation. False, omitted or invalid
approval values cancel the entire batch without running installation commands.
The returned array follows input order, with one `{ pack, status }` entry per
request. `status` is `installed` (with `path`), `failed` (with `error`), or
`cancelled` when approval is not granted. An empty batch returns an empty array.
Malformed pack arrays reject the call. For approved batches, invalid pack IDs and
installation failures are reported individually; remaining packs are still attempted.

### Pack Catalogs

```typescript
const api = (await csolutionExtension.activate()).getApi(3);
const catalog = await api.getPacks();
const installed = await api.getPacks({ scope: 'installed' });
```

Default/`all` merges the local `.Web/index.pidx` catalog with installed RPC packs by
identifier and version. The index lists only its latest version per pack family,
may be stale, and does not provide descriptions. Installed packs can supply older
versions and descriptions. `installed` queries only RPC. Every scope returns `{ packs }`.
Catalog pack records contain `id`, `version`, and optional `description`,
`installed` and `path`, sorted by ID. Installation status is unknown when RPC
fails, rather than falsely claiming that indexed records are uninstalled.
Successful sources are retained when another source fails, so
catalog results may be incomplete without an explicit indication.
Queries wait for pack initialization without loading or activating a solution.
For solution-free catalog queries, RPC receives `context: ''`.

### Used Packs

```typescript
const result = await api.getPacks({ scope: 'used', context: 'App.Debug+Board' });
```

`used` requires an explicit, exact context in the loaded solution's active target
set. It returns `{ packs }`, retaining only RPC records marked
used, in RPC order without deduplication. Records contain `id`, `version` from
the pack ID and optional `description`. A matching non-missing resolved RPC
reference supplies `installed: true` and its optional `path`. Without that
evidence these fields are absent, not a claim that the pack is uninstalled.

Missing/blank context, an unloaded solution, unknown context, RPC failure,
malformed/unversioned used IDs and detected solution/context changes reject.
A successful query with no used records returns an empty pack array. The query
does not load a solution, change selection, install packs or write files. It uses
the shared RPC session and does not guarantee snapshot isolation during editing
or reloading. V2 is unchanged.

### Missing Packs

```typescript
const result = await api.getPacks({ scope: 'missing', context: 'App.Debug+Board' });
```

`missing` returns `{ packs }` with one record per RPC reference
explicitly marked missing, preserving RPC order and duplicates. Each record has
`pack` (the original requirement), `origin` and optional `resolvedPack` when supplied
by RPC. Requirements can be unversioned or contain version ranges, so these are
not resolved pack identities: no `id`, `version`, installation flag or path is invented.
All scopes use the same result type with optional pack-record fields; check the
requested scope before using a field. Parent pack `used` flags do not filter
missing references.

The query requires an explicit, exact context in the loaded solution's active
target set. Missing/blank context, an unloaded solution, unknown context, RPC
failure and detected solution/context changes reject. Success with no missing
references returns an empty array. It does not load solutions, change selection,
install packs or write files. Shared RPC access does not provide snapshot isolation.
V2 remains unchanged.

### Pack Filtering

All four pack scopes accept an optional `filter: { text?: string }`:

```typescript
const result = await api.getPacks({
    scope: 'used',
    context: 'App.Debug+Board',
    filter: { text: 'cmsis' },
});
```

Text is a case-insensitive literal substring, not a regex. All/installed/used
match `id` or `description`; missing matches only the original `pack` requirement,
not `origin` or `resolvedPack`. Omitted/empty text means no restriction; whitespace
is literal. Filtering preserves order and duplicates, and captures
text before awaiting sources. It runs after existing validation and mapping:
even a filter that matches nothing does not bypass prerequisites, malformed used
IDs or source errors. No extra queries are made, and source selection is unchanged.

### Debuggers and Toolchains

```typescript
const debuggers = await api.getDebuggers();
const toolchains = await api.getToolchains();
// { name: 'AC6', version: '6.24.0', path: 'C:\\ArmCompiler\\bin',
//   registrationVariable: 'AC6_TOOLCHAIN_6_24_0' }
```

`getDebuggers(): Promise<string[]>` returns the exact canonical adapter names
from the extension's shipped `debug-adapters.yml`, in declaration order. Casing,
spaces and punctuation are preserved, for example `CMSIS-DAP@pyOCD`. Alias names
are not included. An empty catalog returns `[]`; failure to load it rejects the
promise. This lists supported adapter configurations, not connected probes.

`getToolchains(): Promise<CsolutionApiV3.Toolchain[]>` returns registered
toolchains from the resolved current window environment. Each record contains
`name`, `version`, `path` and `registrationVariable`, all strings. Registrations
match `<NAME>_TOOLCHAIN_<major>_<minor>_<patch>` case-insensitively; `NAME` starts
with a letter and contains only letters and digits. The name and registration
variable retain their original case, version components are joined with dots,
and paths retain their original separators. Undefined, empty or whitespace-only
paths and malformed registration variables are excluded. Multiple registered
versions remain separate records; no registrations returns `[]`.

Toolchain listing uses the same environment owner and activation wait as
`getToolsEnvironment`. Arm Tools contributions override matching environment
variables case-insensitively. It does not scan PATH, inspect compiler binaries,
check path existence or verify that a registered toolchain works. Array ordering
does not indicate compiler preference. Provider errors reject the promise;
Arm Tools activation failure uses the available environment as described below.

### Tools Environment

```typescript
const api = (await csolutionExtension.activate()).getApi(3);
const yaml = await api.getToolsEnvironment();
```

Returns fresh YAML in the [tools-environment format](../schemas/tools-environment.md)
without requiring a loaded solution or reading/writing the generated workspace
file. The getter and conversion writer share the same environment owner and
serializer. A loaded solution supplies optional relative `solution` metadata.

This is the current **VS Code window environment**, including configured variables,
built-in tools and currently available Arm Tools contributions. Multi-root windows
share that environment: selecting an Explorer folder does not select an isolated
tool environment. The getter waits for an in-progress Arm Tools activation through
the existing provider, but does not guarantee that every workspace root has been
activated. Missing or disabled Arm Tools leaves the available built-in/configured
environment; activation failure follows the existing writer's available-state behavior.

Arm Tools owns activation, download permissions and prompts. The getter may activate
the enabled extension, but does not invoke vcpkg, acquire tools independently, or
accept folder/download-consent options.

### API V3 Smoke Tests

[The extension-host fixture](../src/api/extension-host-v3-smoke.ts) runs against the
real extension. Its tools-environment mode uses a multi-root window to check
configured variables, built-in tools, nonempty PATH, exact debugger names against
the shipped catalog, toolchain record shape and serialization, live registration
updates, fresh results, repeatable output, V2 compatibility, unchanged solution
selection and absence of generated files in both roots. It uses a controlled
toolchain registration, so no compiler installation is required. It restores the
workspace setting and disposes the API in `finally`.

Build the extension with `npm run build` after a clean checkout or changes to
extension sources. The launch preparation task compiles the fixture before
each run. Select
**API V3 Smoke Tests**, press **F5**, and choose **Tools Environment** from the picker.
The preparation task also creates a workspace with two fresh empty
folders under the ignored `.vscode-test/api-v3-smoke` directory on each run.
No manual workspace setup or path input is needed. Previous run folders are retained
for inspection. The launcher uses `--extensionTestsPath` to invoke the fixture's
exported `run()` function directly. Launch **API V3 Smoke Tests** again to rerun
a scenario. Each launch uses an isolated user-data directory
and requires the repository's bundled tools and the extension's normal dependencies.
Arm Tools remains responsible for any activation prompts. No installed packs or
loaded solution are required. Activation waiting/failure and loaded-solution YAML
parity are covered by the focused unit tests.

#### Solution Getter and Target Selection Smoke Modes

- **Solution Getters (Empty Window)**: checks all ten solution/hardware getters
    without a solution, V3 availability and V2 isolation, repeated deactivation
    without a selected solution, setter rejection without a loaded solution, and two successive `CMSIS_PACK_ROOT` overrides supplied
    through the extension's environment configuration after activation. Restores
    the configuration and verifies the original pack root. No packs are required.
- **Solution Getters and Target Selection (Loaded Solution)**: opens a fresh copy
    of [the selection fixture](../test-data/api-v3-packs/Selection.csolution.yml).
    Requires installed `ARM::CMSIS` and `ARM::Cortex_DFP` packs and working Toolbox
    conversion; downloads and web services are disabled. Activates the fixture
    through the API, repeats activation, and checks
    selection immediately after each awaited call. Waits for generated hardware
    data, checks device/DFP values, absent board/BSP values, actual pack
    and cbuild-run paths, and parity with registered commands for command-backed getters.
    Enumerates `CM3` and `CM3@Smoke` through `getTargets`, verifies the list remains
    unchanged across selections, and checks an empty list after deactivation.
    Switches to `CM3@Smoke`, repeats that selection, then returns to the unnamed
    `CM3` set. Checks persisted settings and getter results immediately after
    each setter and after an explicit refresh. Invalid selections must reject
    without changing settings. Solution/project inputs remain byte-for-byte
    unchanged. Finally deactivates through the API, verifies cleared selection and
    hardware data and setter rejection, then repeats deactivation. Reactivates the
    fixture, waits for its hardware data and persisted target selection, and clears
    selection again. Cleanup restores
    the original target selection if the fixture is still active after a failure.

Choose either mode from the same **API V3 Smoke Tests** picker. Both dispose the
API in `finally` and use disposable workspaces prepared by the launch task.
These are extension-host integration checks, not mocked unit tests or hardware
flash/debug tests. Target selection waits for refresh, not background conversion
completion; the initial hardware assertions explicitly wait for conversion data.

#### Convert Solution Smoke Mode

Choose **Convert Solution (Loaded Solution)** from the **API V3 Smoke Tests**
picker. This runs real Toolbox conversions against a fresh disposable copy of
[the selection fixture](../test-data/api-v3-packs/Selection.csolution.yml).
Requires installed `ARM::CMSIS` and `ARM::Cortex_DFP` packs and working Toolbox
conversion; downloads, web services and conversion on file changes are disabled.
For an isolated command-line extension-host run, pass `--disable-extensions` to
VS Code; the extension under development still loads, while unrelated installed
extensions cannot interfere with fixture activation.

The scenario checks V3 exposure and V2 isolation, rejection without a loaded
solution, conversion with omitted options and with `updateRte: true`, the complete
returned payload and JSON serialization, generated cbuild-index/context files,
unchanged solution/project inputs and active selection, and rejection after
deactivation. It logs both results and an explicit success message, then
deactivates the solution and disposes the API in `finally`. Conversion event
suppression is covered by the focused converter unit tests, not observable through
the public extension API.

#### Build and Build Result Smoke Mode

Choose **Build and Build Results (Loaded Solution)** from the **API V3 Smoke Tests**
picker. Preparation creates a fresh copy of the selection fixture with a small
library project and [a controlled compiler warning](../test-data/api-v3-packs/build.c).
Requires installed `ARM::CMSIS` and `ARM::Cortex_DFP` packs, a working registered
AC6 compiler with its license, and the usual CMake/Ninja build tools. Downloads,
web services, and automatic refresh on file changes are disabled. No board or
debug probe is used.

The scenario calls V3 `build()` and immediately awaits `getBuildResult(execution)`.
It checks the returned task handle, exit code `0`, retained warning text, repeated
promise lookup, JSON serialization, cross-instance lookup, and the latest result.
It then replaces the disposable C source with a deliberate compiler error and
builds again, checking a nonzero exit code, captured diagnostics, separate execution
handles, output isolation, an unchanged first result, and the newer failure as
the latest result. Initial setup must not populate latest results, unknown handles
must reject, and V2 must not expose the new method.

Each result wait has a two-minute deadline. Cleanup restores the C source,
deactivates the solution, and disposes both API instances. Check the Debug Console
for the explicit `API V3 build:` success message and any extension-host errors.

#### Pack Smoke Modes

Choose a scenario from the **API V3 Smoke Tests** picker when launching with **F5**.
The preparation task creates the appropriate disposable workspaces, and the selection runs a scenario in the
shared [extension-host fixture](../src/api/extension-host-v3-smoke.ts):

- **Install Packs (Real Installation)**: runs in an empty window with no installed-pack
    prerequisite. Checks V3 exposure, V2 isolation, an empty batch, exact promise
    rejection for non-array input, rejection for non-string array entries,
    cancellation with `approved: false` and unchanged solution selection,
    then requests `ARM::CMSIS@6.0.0` and `ARM::Cortex_DFP@1.2.0` with `approved: true`.
    Selecting this mode authorizes these real installations; there is no approval
    dialog. Checks ordered successful results, version paths and installed PDSC
    files. Requires network access for packs not already cached. Packs remain in
    the configured pack cache; existing installations are accepted. Rerunning the
    scenario also supplies approval automatically.
- **Installed Packs**: queries only `scope: 'installed'` via RPC in an empty window.
    Requires installed packs and a backend that accepts `GetPacksInfo` with an
    empty context without a loaded solution. It does not query the index-backed catalog.
- **All Packs (Index)**: checks installed packs and the combined default catalog in
    an empty window. Requires `.Web/index.pidx` and at least one indexed pack not
    installed locally, in addition to the RPC prerequisites above.
- **Used Packs (Loaded Solution)** and **Missing Packs (Loaded Solution)**: each opens a fresh disposable copy of
    [the pack fixture](../test-data/api-v3-packs/Components.csolution.yml), containing
    only its respective solution file, the shared project and the
    [.vscode settings](../test-data/api-v3-packs/.vscode/settings.json), which disable
    pack downloads, web services and automatic conversion. Requires already
    installed `ARM::CMSIS` and `ARM::Cortex_DFP`. These modes activate the normal or
    deliberately missing-pack solution and check used/missing records, literal
    filters, serialization, repeatability, invalid contexts and unchanged inputs
    and selection. No component-discovery API is required.

Normal extension activation can generate workspace artifacts in the disposable
loaded-pack folders. Verify the scenario's explicit success message in the Debug
Console and check for test errors; the VS Code launcher can return zero even when
the extension-host test fails. Failures propagate to the extension test runner.
All modes dispose the API. The launch configuration sets `CMSIS_V3_SMOKE_MODE` internally to select
the shared fixture's scenario; it does not configure the extension or public API.

## API version 2

The API version 2 provides a more streamlined and efficient way to interact with the CMSIS components, making it easier
to integrate and utilize these features in other extensions.

### Query available boards

This function allows you to query the available boards based on optional filter arguments. It returns a list of boards
that match the specified criteria, providing detailed information about each board, including its vendor, name,
revision, and associated packs.

Example:

```typescript
    const filter: BoardFilter = { /* optional filter arguments */};
    const boards = await api.getBoards(filter); // BoardData[]
    console.log(`Available boards (${boards.length}):`);
    for (board of boards) {
        const pack = await board.pack;
        let packId = ''
        if (pack) {
            let packVersion = ''
            if (pack.version) {
                packVersion = `@${pack.version}`
            }
            packId = ` (${pack.vendor}::${pack.name}${packVersion})`
        }
        console.log(` - ${board.vendor}::${board.name}:${board.rev ?? ''}${packId}`)
    }
```

### Query available devices

Similar to querying boards, this function allows you to query the available devices based on optional filter arguments.
It returns a list of devices that match the specified criteria, providing detailed information about each device,
including its vendor, name, and associated packs.

Example:

```typescript
    const filter: DeviceFilter = { /* optional filter arguments */};
    const devices = await api.getDevices(filter); // DeviceData[]
    console.log(`Available devices (${devices.length}):`);
    for (device of devices) {
        const pack = await device.pack;
        let packId = ''
        if (pack) {
            let packVersion = ''
            if (pack.version) {
                packVersion = `@${pack.version}`
            }
            packId = ` (${device.pack.vendor}::${device.pack.name}${packVersion})`
        }
        console.log(` - ${device.vendor}::${device.name}${packId}`)
    }
```

### Query available project drafts

Retrieve a list of available project drafts for a selected board and/or device. This function helps you identify and
select project drafts that are compatible with the specified hardware, providing a convenient way to kickstart new
projects.

Example:

```typescript
    const boardId = boardData.id;   // retrieved by api.getBoards()
    const deviceId = deviceData.id; // retrieved by api.getDevices()
    const drafts = await api.getDraftProjects(boardId, deviceId); // DraftProjectData[]
    console.log(`Available project drafts (${drafts.length}):`);
    for (draft of drafts) {
        const pack = draft.pack;
        let packId = ''
        if (pack) {
            let packVersion = ''
            if (pack.version) {
                packVersion = `@${pack.version}`
            }
            packId = ` (${pack.vendor}::${pack.name}${packVersion})`
        }
        console.log(` - ${draft.name}${packId}`)
    }
```

### Create a new solution from a project draft

This function allows you to create a new solution from a selected project draft. It copies the project draft into the
specified folder, adapts it for the given board and device, and opens it in a new instance of the code editor. This
streamlines the process of setting up new projects, ensuring that all necessary configurations are in place.

Example:

```typescript
    const board = boardData;         // retrieved by api.getBoards()
    const device = deviceData;       // retrieved by api.getDevices()
    const draft = draftProjectData;  // retrieved by api.getDraftProjects()
    const projectOptions : CreateNewSolutionOptions = {
        draft, board, device,
        folder: '/path/for/new/solution',
    };
    await api.createNewSolution(projectOptions);
```

### Trigger build tasks

Build, rebuild, or clean tasks can be triggered via the API. This function allows you to specify options such as
`--updateRte` and `--packs` command line flags to cbuild, providing flexibility in how build tasks are executed. This
is useful for automating the build process and ensuring that all necessary dependencies and configurations are up to
date.

Example:

```typescript
    const buildOptions: CsolutionApiV2.BuildOptions = {
        clean: false,       // --clean
        rebuild: false,     // --rebuild
        updateRte: false,   // --update-rte
        packs: false        // --packs
    };
    await api.build(buildOptions);
```

## API version 1 (broken, deprecated)

The API version 1 is broken and not accessible from v1.50.0 onwards.

### Broken API calls

The following calls changed their behavior.

#### getBoards

The `APIv1::getBoards()` call now returns only boards found in locally installed packs instead of all indexed packs.
Consider using `APIv2::getBoards()` instead.

#### getDevices

The `APIv1::getDevices()` call now returns only devices found in locally installed packs instead of all indexed packs.
Consider using `APIv2::getDevices()` instead.
