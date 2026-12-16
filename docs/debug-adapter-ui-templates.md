# Device-aware debug adapter UI definitions

Adapter `user-interface` sections support `${{ expression }}` expressions in
`section`, `description`, `condition-message`, and YAML binding
names and values. A `condition` can be a boolean or a complete expression; only
boolean `true` makes the section available. An omitted condition means true.
Expressions use the existing host-side Eta JavaScript expression engine.

## Expression context

`config` contains the effective `debugger` subtree for the active target
set. Each evaluation reads the current in-memory model, including unsaved edits
and undo/redo. A hidden option contributes neither its saved value nor its
default to `config`. The preview also omits it from generated debugger YAML.
Its value remains in the settings model and reappears in both outputs
when the option becomes visible. Registry option defaults, including user
overrides, fill missing visible values in storage units. Explicit values, including `false`, `0`, and null
markers, take precedence. Cleared string and file fields become `null` in
`config`; optional properties can also be absent. Expressions must handle both,
for example `(config.args ?? '').length > 0` or `config.args?.trim() ?? ''`.
Empty strings do not need to be stored as quoted YAML values.
Defaults apply within existing sections and sequence entries; optional sections
and Add candidates are not instantiated. Evaluation does not write defaults into
the solution.

`device` contains the complete device object from the active device's
`GetDeviceInfo` response. Processor, memory, pack, and additional returned
properties remain accessible. Trace metadata is anticipated as:

```typescript
trace?: {
    serialwire?: boolean;
    tracebuffer?: {
        name?: string;
        start?: number;
        size?: number;
    }[];
};
```

When `trace` is absent, its template value defaults to
`{ serialwire: true, tracebuffer: [{}] }`. An existing trace object is authoritative:
absent `serialwire` means false, and absent `tracebuffer` means an empty list.

`config.defaults` contains the selected adapter's top-level registry defaults. An adapter
without a `defaults` mapping supplies an empty object. An option can reference a
registry value directly, for example `default: ${{ config.defaults.gdbserver.port }}`.

These namespaces are read-only views. They and the registry expressions stay in
the extension host; the webview receives presentation snapshots and opaque actions.

## Conditions and implicit expansion

Subsections use `usage: fixed` by default. Use `addable` to offer a new instance
and `added` for a configured instance that can be removed. Adding a subsection enables it
and applies its option defaults. The legacy spellings
`available` and `used` are accepted as aliases for `addable` and `added`.

The following subsections belong under a Trace section bound to the `trace`
sequence. Their existing switch bindings and option definitions can be retained.

```yaml
- section: Serial Wire
  condition: '${{ device.trace.serialwire && config.protocol === "swd" }}'
  condition-message: Serial Wire trace requires device support and SWD.
  yml-node:
    name: swo-uart
    select:
      node: mode
      selected: [file, server]
      unselected: off
  usage: addable
  select: true
  options: []

- section: 'Trace Buffer${{ device.trace.tracebuffer.name ? " (" + device.trace.tracebuffer.name + ")" : "" }}'
  yml-node:
    name: trace-buffer
    value: '${{ device.trace.tracebuffer.name }}' # Repeat this entire subsection for each buffer.
    select:
      node: mode
      selected: [file, server]
      unselected: off
  usage: addable
  select: true
  options: []
```

`yml-node.value` drives expansion. A scalar produces one section; a sequence
produces one per unique selector in source order. Repeated selectors use the
first matching record for labels, options, and defaults. An empty sequence produces no Add choices. A whole
expression retains its result type, while embedded expressions produce text.
Selector values can be strings, finite numbers, booleans, or null.

A complete property-path expression automatically projects through arrays.
For example, `device.trace.tracebuffer.name` produces one selector per buffer,
retaining an unnamed buffer as null. The resulting section's label,
binding, and condition use the same originating record. References to
`device.trace.tracebuffer.start` and `.size` therefore stay associated with that
buffer. The complete source array remains available, including `.length` and
indexed access. Nested property projections preserve source order.

`processors` contains the effective processor records selected by the active
projects and images, falling back to all device processors when none are
explicitly selected. It retains the records' device metadata and supplies one
unnamed record when processor names are unavailable. Use `processors.name` for
per-processor settings; `device.processors` continues to expose the complete
device list. Both support correlated property-path expansion.

Only the binding value multiplies sections; other fields do not create independent
combinations. A valued binding receives a stable identity
from its marker and scalar value. Existing bindings without `value` retain their
marker-only identity and storage behavior.

Named buffers are stored as `trace-buffer: MTB`; unnamed buffers use
`trace-buffer: null`. Each can be added, edited, switched, and removed independently.
Expression exceptions and malformed expression syntax are caught and logged with
the failing expression. Evaluation continues with `undefined`: a failed condition
becomes false, a failed section label or interpolated fragment becomes empty text,
and failed optional display text is omitted. Other expressions, siblings, and
children continue to be evaluated.

If an expression fails while computing a YAML binding name or selector, the section and its children remain visible with a warning
and read-only fields. Edit, Browse, Open, enable, Add, and Remove actions are
unavailable until the storage location can be resolved. Defaults and edits never
fall back to the parent container. Existing YAML remains unchanged.

Invalid declaration types and conflicting concrete identities or selectors are
reported through host diagnostics; invalid declarations and conflicting Add
choices are suppressed.

When a configured section fails its condition, its YAML is preserved and its
warning uses `condition-message`, or a generic unsupported-configuration message.
It can be edited, disabled, or removed, but cannot be enabled while unsupported.
Projected buffer definitions also retain configured names no longer reported by
the device, displaying them with the same unsupported warning.

## Optional markers and compact subsections

`yml-node.optional` defaults to `false`. With the default, markers remain present
and match their exact scalar value, including null and empty values. Set it to
`true` on a valued binding to omit its marker when the resolved value is null or
empty. The sequence entry and its options still exist. Optional empty selectors
match only entries whose marker is absent, null, or empty; they never match named
entries. Existing empty markers are retained when editing other fields. Null and
empty optional selectors share one stable section identity.

For example, Telnet can use ordinary processor subsections:

```yaml
- section: Telnet
  yml-node:
    name: telnet
    kind: sequence
  select: false
  options: []
  subsections:
    - section: '${{ processors.name }}'
      collapsible: false
      yml-node:
        name: pname
        value: '${{ processors.name }}'
        optional: true
      options:
        - name: Telnet Mode
          yml-node: mode
          type: enum
          default: monitor
          values: [monitor, console, server, file, off]
```

Enabling this parent initializes its static processor subsections and their
defaults. Existing single-core map settings remain readable and migrate to
sequence entries when edited, retaining unknown fields and supported comments.
Optional selector markers do not add a component to custom-default option paths,
so the Telnet mode override remains `telnet.mode`. Legacy `pname-options` definitions remain supported.

For a section bound to `stdio`, Manage Solution edits the existing `telnet` key
when it is the only spelling present. New settings use `stdio`. If both keys
exist, `stdio` takes precedence. Disabling the section removes both keys.

`collapsible` defaults to `true` and applies independently to each content
section. Setting it to `false` renders a static header followed by visible
options and child sections. Parent collapse and enablement still apply; child
sections retain their own collapse policy. Sections without content have no
collapse control. In an options-only sequence, `collapsible` applies to each
entry and the sequence header stays visible.

An option default in a repeatable section or a selected sequence entry can use
`siblings` to read the stored
entries in that section. For example, each processor's first RTT channel starts
at 0. Adding a channel after numbers 0 and 4 assigns 5, even if 4 was entered
as `0x04`. The calculation uses the current entries each time the user adds a
channel. Existing channel numbers keep their values and formats.

```yaml
- name: Number
  yml-node: number
  type: number
  default: >-
    ${{ Math.max(-1, ...siblings.map(ch => Number(ch.number ?? -1)).filter(Number.isSafeInteger)) + 1 }}
```

Labeled non-collapsible subsections share a header column when each sibling
is a leaf with one to three visible options. A nested section, repeatable group,
or sibling with more options puts every sibling heading above its controls.
In the condensed layout, the widest header and its actions determine the column
width. Headers and controls appear side by side when there is enough space for
their natural sizes. Narrower rows stack the header above the controls.
Long labels wrap inside their header box in stacked mode. Measurements follow
pane resizing, label changes, font loading, and theme changes without remounting
the controls or losing active edits.

Null, missing, and empty section labels render no heading or collapse control,
regardless of `collapsible`. Their content stays visible without an extra border,
header gap, or indentation. Unlabeled sections without a binding use their sibling declaration
index for UI identity and share their parent’s YAML storage. Existing
actions and warnings remain accessible in a compact control row. Unlabeled
navigation children render inline under their named parent; unlabeled roots
render directly in the content pane without creating blank navigation tabs.

## Option conditions and validation

An option's `condition` and `validation` accept a boolean or a complete template
expression. Both default to true. The host evaluates them for each field on every
settings refresh. Only a true condition shows the field and exposes its actions.
When initializing debugger YAML, the host writes a default only if the option's
condition is true for that entry. For example, a new RTT channel in Standard I/O
mode omits the TCP port even if the port option declares a default. Changing
visibility preserves values the user has already stored. A visible field whose
validation does not return true displays its `validation-message` (default: “Invalid value.”).
The control label shows the diagnostic in a warning icon tooltip. Collapsible
groups repeat the warning on their heading. The navigation tree marks the
nearest tab containing the affected setting. Fields remain editable.

Rules have the usual projected device, processor and effective `config` context.
`entry` is the field's stored YAML map, `siblings` contains the maps in the same
sequence (just the map itself for a standalone map), and `value` is the stored
field before option defaults. A missing field supplies `undefined`. Declared
number fields expose numeric values in storage units for both decimal and hex.

```yaml
- name: TCP port
  yml-node: port
  type: number
  range: [1, 65535]
  condition: ${{ ['server', 'systemview-server'].includes(entry.mode) }}
  validation: ${{ Number(value) >= 1 && Number(value) <= 65535 }}
  validation-message: Enter a TCP port between 1 and 65535.
```

## Discrete clock choices

Enum choices can store strings, numbers, and booleans. A boolean choice retains
its YAML type even when another choice stores the same text as a string.

A `range` on an enum limits its numeric choices, including numeric strings.
Each endpoint can be a JavaScript expression. The bounds are inclusive.
Symbolic choices such as `auto` stay available. If the device changes and the
stored choice falls outside the range, the UI shows the value with a warning
until the user selects an allowed choice. This example uses the adapter maximum
when the device metadata supplies no JTAG clock limit.

```yaml
- name: Clock (Hz)
  yml-node: clock
  type: enum
  values: [auto, 1000000, 4000000, 10000000]
  range: [1, '${{ Math.min(10000000, device.debugconfig?.jtagmaxclock ?? 10000000) }}']
```

## Decimal and hexadecimal numbers

Number editors accept decimal integers and unsigned `0x` hexadecimal integers.
A numeric default also supplies the initial display format, for example
`default: 0x20000000`. Use `format: hex` or `format: decimal` to choose the
initial format explicitly, including for an optional address with no default.

Stored YAML takes precedence. An address stored as `0x000000FF` displays with
its hex digits intact in unscaled units. Typing `255` changes the stored scalar
to decimal even though its value is unchanged. Stepping preserves the current
radix. Ranges apply in display units before scaling into storage units.
Clearing a field removes the stored key and shows the declared default, or
a blank field when the option has no default.

## Registry delivery

The runtime registry under `templates/debug` is downloaded and Git-ignored. This
repository provides the evaluator and a tracked example fixture at
`test-data/debug-adapters/declarative.yml`. Publishing the corresponding definitions
in `debug-adapter-registry` and enhancing the RPC producer are separate changes.
