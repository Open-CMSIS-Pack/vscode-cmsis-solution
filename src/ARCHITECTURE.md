# CMSIS Solution Extension Architecture Documentation

> **Hint:** This documentation uses [Mermaid](https://mermaid.js.org/intro/syntax-reference.html) diagrams. For Visual Studio Code consider installing [Markdown Preview Mermaid Support](https://marketplace.visualstudio.com/items?itemName=bierner.markdown-mermaid).
> Manually crafted diagrams are created with [Draw.io](https://www.drawio.com/). For Visual Studio Code consider installing [Draw.io Integration](https://marketplace.visualstudio.com/items?itemName=hediet.vscode-drawio).

The overall architecture of a Visual Studio Code Extension is given in the following diagram:

![Architecture Overview](ARCHITECTURE.md.d/architecture.png)

A Visual Studio Code extension is split into two main parts: the extension host backend and the Chromium frontend. The extension host backend runs in a separate Node.js process and handles tasks such as file system access, language server communication, and other long-running operations. The Chromium frontend, which is part of the main VS Code window, is responsible for rendering the user interface and handling user interactions. This separation ensures that the UI remains responsive while the backend performs resource-intensive tasks.

Communication between the backend and frontend occurs via a JSON-RPC channel, which allows the frontend to send requests and receive responses. This channel only support structured data but no rich class objects to be transferred.

For testability reasons business logic shall be kept in the backend code as much as possible. Its easier to debug and unit test backend code than involving frontend code.

## Views

The extension contributes a couple of independent views to the Code UI.

### Solution Outline

The Solution Outline docks into the left panel presenting a tree view for the selected solution.

[TO BE DOCUMENTED](views/solution-outline)

### Create Solution

The Create Solution dialog shall present boards, devices, and draft projects to the user. The draft project shall be used to initialize a new solution workspace.

[TO BE DOCUMENTED](views/create-solutions)

### Configure Solution

[TO BE DOCUMENTED](views/manage-layers)

### Context Selection

[TO BE DOCUMENTED](views/manage-solution)

### Manage Components

[TO BE DOCUMENTED](views/manage-components-packs)

### Configuration Wizard

[TO BE DOCUMENTED](views/config-wizard)

## Business Logic

### Data Manager

The Data Manager abstracts access.

[Design Documentation](data-manager/DESIGN.md)

### Target documents

The outline and V3 API share the document manager and its `DocsYamlFile` inventory.
The document key contains the parent and the original URL or local source name.
Managed copies and derived files live under `~/.cmsis/docs`, grouped by hardware
and filename or by Arm document ID and requested version.

- Device and board documents use `<vendor>/<hardware>/<basename>/<filename>`.
  The inventory retains the original URL, including its query and fragment.
- Common Arm documents use `<id>-<version>/<id>-<version>.<format>`.
  For example, the local copy of `100230/latest` is `100230-latest/100230-latest.pdf`.
  The requested version stays in the path when the service resolves a specific edition.

`downloadDocument` validates the downloaded PDF before publishing it. Arm URLs
resolve through the Arm documentation metadata service. Simultaneous callers share
the transfer. `importDocument` associates a user-selected local file with an existing
URL. Both operations clear a pending request on success. A failed refresh keeps the
previous copy and records the failure. The outline owns its overwrite prompts, and
V3's `requestDocument` owns the prompt to obtain a document manually.

`removeLocalCopy` deletes the managed folder and keeps the URL. `removeDocument`
removes a user entry and its managed folder. Inventory saves and external file
changes notify consumers. [V3 document API](../api/README.md#target-documents)

Open Documentation reads the current inventory and opens the local file when it
exists. Otherwise it opens the original document URL.

### Solar Search Client

[TO BE DOCUMENTED](solar-search)

### Graceful Stop of pyOCD Load+Run Tasks

The extension manages the pyOCD processes used by CMSIS Load+Run so CMSIS Stop
can request graceful shutdown, wait for process exit, and retain the final
messages in the task terminal. Load+Run remains a compound task that executes
Load first and starts Run only after Load succeeds.

#### Task generation and execution

[`DebugLaunchProvider`](debug/debug-launch-provider.ts) renders the registry
adapter templates and saves their task definitions to `.vscode/tasks.json`
without overriding task types. The CMSIS-DAP and ST-Link pyOCD templates provide
`"type": "cmsis-csolution.pyocd"` for **CMSIS Load** and **CMSIS Run**. Arguments,
working directory, and compound dependencies are retained.

**CMSIS Erase** and **CMSIS TargetInfo** retain `"type": "shell"` and do not use
managed pyOCD execution. Other pyOCD tasks also remain shell tasks, keeping the
change scoped to the Load+Run shutdown workflow. Regenerating
tasks also restores Erase and TargetInfo to shell execution if they were
previously generated with the managed type.

Task generation happens before Load+Run executes.
Successful, non-detection solution conversion invokes the update command through
[`SolutionManager`](solutions/solution-manager.ts). Existing generated files can
also be refreshed with **Update Debug Tasks and Launch Configurations**
(`cmsis-csolution.updateDebugTasks`). Automatic updates to `tasks.json` and
`launch.json` require the **Auto Debug Launch** setting
(`cmsis-csolution.autoDebugLaunch`) to be enabled. When disabled, the update command
does not save changes to either file, preserving manual configuration.
Updating the task type does not
require a corresponding change to the launch configuration.

[`PyocdTaskProvider`](debug/pyocd-task-provider.ts) resolves configured tasks to
VS Code `CustomExecution` instances. Each execution creates a `PyocdTerminal`
implementing `Pseudoterminal`, which launches the process using the extension's
tools environment, forwards stdout/stderr, and reports completion. Active
terminals are tracked individually; Stop requests match task name and workspace
scope. Stopping Load+Run requests shutdown of its active Load or Run child.

#### Platform-specific shutdown

On Linux and macOS, the terminal launches pyOCD directly and sends SIGINT to its
child process when shutdown is requested.

On Windows, [`pyocdWindowsHost`](debug/pyocd-windows.ts) is an embedded PowerShell
script containing a C# helper. PowerShell's `Add-Type` compiles the C# code at
runtime when the task starts. The helper detaches from any inherited console,
allocates its own hidden Windows console, and launches pyOCD inside it. Its
redirected streams carry pyOCD output back to the pseudoterminal.

The extension sends `stop\n` through the helper's private stdin pipe. The helper
then calls `GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0)`. This delivers Ctrl+C to
processes attached to that console, allowing Python's `KeyboardInterrupt` handling
to shut down pyOCD's servers and release resources. A console handler protects
the helper itself. Graceful delivery is scoped by the isolated console rather
than by a pyOCD process ID, so other consoles remain unaffected.

PowerShell/C# was selected because Node.js cannot directly invoke these Windows
console APIs, and Node's Windows SIGINT handling did not demonstrate graceful
pyOCD shutdown. C# accesses the APIs through P/Invoke, while Windows PowerShell
provides runtime compilation without an additional Python interpreter, native
Node addon, or separately built helper executable. The tradeoffs are startup and
compilation overhead and dependence on policies permitting PowerShell `Add-Type`.

#### Cancellation, output, and timeout handling

[`CmsisCommands`](tasks/commands/cmsis-commands.ts) routes CMSIS Stop through the
provider instead of immediately calling VS Code's task termination API for an
active managed task or its compound parent. The task terminal stays connected
until the child exits, receives the final output and result, and remains visible
because its presentation option `close` is set to `false`. Terminal Ctrl+C also
requests graceful shutdown. Standard pyOCD output and actionable helper errors
are reported in the task terminal. Explicit task termination or closing the
terminal can disconnect its UI early.

The provider independently captures `PyocdTerminal.onDidWrite` for API V3
`getPyocdTaskResult(execution)` on managed CMSIS Load and CMSIS Run tasks. Execution
handles identify results; callback/start event matching includes workspace scope,
task name and command arguments/options. Capture continues after terminal UI
detachment and settles before managed completion is published. It retains a tail
of 256 Ki UTF-16 code units per execution, with a truncation notice in the returned
text, and the latest 20 completed execution results. Terminal forwarding is not
truncated. This uses the build-result capture pattern without changing build
result semantics or adding an output channel.

Process exit alone does not complete a task: the child `close` event follows
stream closure and decoder flushing. The shutdown timer leaves an already exited
process to this close path so that trailing output is retained. The Windows
helper waits for its stdout/stderr copy tasks before returning. Forced termination
can still lose unflushed pyOCD output or interrupt helper forwarding; capture only
retains text that reaches the terminal forwarding boundary.

Cancellation reports exit code **130**, even if pyOCD handles the interrupt and
returns zero. A cancelled Load therefore fails its sequential dependency and
cannot advance to Run. Completion is reported once and removes the terminal from
tracking. Managed completion events supply exit codes to the existing UI
lifecycle handling because `CustomExecution` does not provide OS process events.

The Windows helper allows five seconds for graceful shutdown before using
`taskkill /PID ... /T /F` on the pyOCD process tree. The extension also has a
six-second fallback: it terminates the Windows helper's process tree, or sends
SIGKILL to the owned pyOCD process on Linux/macOS. Forced termination is reported
in the output so it can be distinguished from graceful shutdown.

```mermaid
flowchart TD
    Template["Registry template: cmsis-csolution.pyocd Load and Run"] --> Generate["Generate tasks.json<br/>Preserve template task definitions"]
    Generate --> Compound["CMSIS Load+Run<br/>Sequential Load, then Run"]
    Compound --> Provider["TaskProvider → CustomExecution → Pseudoterminal"]
    Provider --> Platform{"Platform"}
    Platform -->|Windows| Helper["PowerShell compiles C# helper<br/>Launch pyOCD in isolated console"]
    Platform -->|Linux / macOS| Direct["Launch pyOCD directly"]

    Stop["CMSIS Stop<br/>Keep task terminal connected"] --> Request["Provider requests graceful shutdown"]
    Request -->|Windows: private stdin pipe| Helper
    Helper --> CtrlC["GenerateConsoleCtrlEvent<br/>Ctrl+C in isolated console"]
    Request -->|Linux / macOS| Signal["Send SIGINT to pyOCD"]
    Direct -.-> Signal
    CtrlC --> Exit["pyOCD closes servers and exits"]
    Signal --> Exit
    Request --> Timeout["Shutdown timeout"]
    Timeout -->|Still running| Force["Force termination of owned process<br/>Windows: process tree"]
    Force --> Finish["Report cancellation: exit code 130"]
    Exit --> Finish
    Finish --> Retain["Show final output; leave terminal visible<br/>Cancelled Load prevents Run"]
```
