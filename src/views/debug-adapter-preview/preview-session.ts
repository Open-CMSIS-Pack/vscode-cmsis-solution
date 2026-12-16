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

import { CTreeItem, ETreeItemKind, type ITreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { CTreeItemYamlFile } from '@open-cmsis-pack/cmsis-common/tree-item-file';
import { JsonFile } from '@open-cmsis-pack/cmsis-common/json-file';
import { DebugAdaptersYamlFile, type DebugAdapter } from '../../debug/debug-adapters-yaml-file';
import { DebugAdapterSections } from '../../debug/debug-adapter-sections';
import { configWithDefaults, effectiveDebugConfiguration, templateDevice, templateProcessors, type DeviceWithTrace } from '../../debug/debug-adapter-templates';
import { DebuggerWrap } from '../../solutions/files/csolution-wrap';
import { AdapterSettingsPresenter } from '../manage-solution/adapter-settings-presenter';
import type { AdapterSnapshot, SettingsActionRequest, SettingsActionResult } from '../manage-solution/settings-contract';
import type { PreviewState } from './messages';

/** Owns detached debugger trees and uses the production model without writing source or solution files. */
export class PreviewSession {
    private adapters: DebugAdapter[] = [];
    private adapter = '';
    private device?: DeviceWithTrace;
    private selectedDevice = '';
    private contextError?: string;
    private usedProcessors: string[] = [];
    private generation = 0;
    private readonly presenter = new AdapterSettingsPresenter();
    private readonly configurations = new Map<string, DebuggerWrap>();
    private snapshot?: AdapterSnapshot;
    private effectiveConfig: Record<string, unknown> = {};
    private generatedYaml = '';
    private error?: string;

    /** Binds action identities to the source document rather than the active editor. */
    constructor(private readonly uri: string) {}

    /** Invalidates actions immediately, including while a debounced buffer parse is pending. */
    public suspend(message: string): void {
        this.generation++;
        this.error = message;
    }

    /** Parses an unsaved buffer using the existing file owner and retains the last valid preview on failure. */
    public update(text: string, trusted: boolean): void {
        this.suspend('Updating preview…');
        try {
            if (!trusted) {
                throw new Error('Trust this workspace to evaluate debug adapter UI expressions.');
            }
            const buffer = new CTreeItemYamlFile();
            buffer.text = text;
            const root = buffer.parse();
            if (buffer.parser?.errors.length) {
                throw new Error(buffer.parser.errors.join('\n'));
            }
            const entries = root?.getGrandChildren('debug-adapters') ?? [];
            if (!entries.length) {
                throw new Error('Expected a debug-adapters sequence containing a named adapter.');
            }
            // A template is irrelevant to UI authoring, but required by the runtime file owner.
            // Supply it only in this detached tree so its normalization can be reused unchanged.
            for (const entry of entries) {
                if (!entry.getValue('name')) {
                    throw new Error('Each debug adapter needs a name.');
                }
                entry.setValue('template', entry.getValue('template') || 'preview');
            }
            const file = new DebugAdaptersYamlFile();
            file.rootItem = root;
            const adapters = file.debugAdapters;
            if (new Set(adapters.map(adapter => adapter.name)).size !== adapters.length) {
                throw new Error('Debug adapter names must be unique.');
            }
            const adapter = adapters.some(candidate => candidate.name === this.adapter) ? this.adapter : adapters[0].name;
            // Compile before committing the new declarations, keeping a failed edit transactional.
            const previous = this.adapters;
            const previousName = this.adapter;
            this.adapters = adapters;
            this.adapter = adapter;
            try {
                this.prepare();
            } catch (error) {
                this.adapters = previous;
                this.adapter = previousName;
                throw error;
            }
            this.error = undefined;
        } catch (error) {
            this.error = error instanceof Error ? error.message : String(error);
        }
    }

    /** Changes the preview definition while retaining each adapter/device's temporary configuration. */
    public selectAdapter(name: string): void {
        if (!this.error && this.adapters.some(adapter => adapter.name === name)) {
            this.adapter = name;
            this.generation++;
            this.prepare();
        }
    }

    /** Injects the complete csolution response, preserving unnamed processor records. */
    public selectDevice(device?: DeviceWithTrace): void {
        this.device = device;
        this.selectedDevice = device?.id ?? '';
        this.contextError = undefined;
        this.usedProcessors = this.processors;
        this.generation++;
        if (!this.error) {
            this.prepare();
        }
    }

    /** Applies detached device JSON and retains the last valid context when parsing or compilation fails. */
    public editDeviceContext(text: string): void {
        if (this.error) {
            return;
        }

        try {
            const file = new JsonFile('');
            file.text = text;
            const device = file.parse();
            if (file.errors.length) {
                throw new Error(file.errors.join('\n'));
            }
            validateDeviceContext(device);

            const previousDevice = this.device;
            const previousProcessors = this.usedProcessors;
            this.device = device as DeviceWithTrace;
            this.usedProcessors = this.usedProcessors.filter(name => this.processors.includes(name));
            if (!this.usedProcessors.length) {
                this.usedProcessors = this.processors;
            }

            this.generation++;
            try {
                this.prepare();
            } catch (error) {
                this.device = previousDevice;
                this.usedProcessors = previousProcessors;
                throw error;
            }
            this.contextError = undefined;
        } catch (error) {
            this.contextError = error instanceof Error ? error.message : String(error);
        }
    }

    /** Restricts the effective cores while leaving device.processors intact. */
    public selectProcessors(names: string[]): void {
        if (!this.error && names.length && names.every(name => this.processors.includes(name))) {
            this.usedProcessors = [...new Set(names)];
            this.generation++;
            this.prepare();
        }
    }

    /** Restores defaults for the currently selected adapter/device/processor scenario. */
    public reset(): void {
        if (!this.error) {
            this.configurations.delete(this.key);
            this.generation++;
            this.prepare();
        }
    }

    /** Applies detached settings changes and cancels visual-only file actions without external operations. */
    public act(request: SettingsActionRequest, enabled = true): SettingsActionResult | undefined {
        if (!this.snapshot) {
            return undefined;
        }
        const action = this.presenter.resolve(request);
        let status: SettingsActionResult['status'] = 'rejected';
        if (enabled && !this.error && action) {
            const model = this.model();
            switch (action.kind) {
                case 'edit':
                    model.setParameter(action.root, action.path, action.option!['yml-node'], action.value as string | number, action.option?.pname, action.entry);
                    status = 'applied';
                    break;
                case 'toggle':
                    model.setEnabled(action.root, action.path, action.value as boolean);
                    status = 'applied';
                    break;
                case 'add':
                    model.add(action.root, action.path);
                    status = 'applied';
                    break;
                case 'remove':
                    model.remove(action.root, action.path);
                    status = 'applied';
                    break;
                case 'appendEntry':
                    model.appendEntry(action.root, action.path);
                    status = 'applied';
                    break;
                case 'removeEntry':
                    if (action.entry) {
                        model.removeEntry(action.root, action.path, action.entry);
                        status = 'applied';
                    }
                    break;
                case 'browse':
                case 'open':
                    status = 'cancelled';
                    break;
            }
            this.prepare();
        }
        return { requestId: request.requestId, status, snapshot: this.snapshot };
    }

    /** Returns the named cores offered by the selected device. */
    private get processors(): string[] {
        return this.device?.processors?.flatMap(processor => processor.name ? [processor.name] : []) ?? [];
    }

    /** Separates temporary values for independently selectable preview scenarios. */
    private get key(): string {
        return JSON.stringify([this.adapter, this.selectedDevice, this.usedProcessors]);
    }

    /** Lazily creates a debugger tree owned exclusively by this session. */
    private get debugger(): DebuggerWrap {
        let debuggerWrap = this.configurations.get(this.key);
        if (!debuggerWrap) {
            debuggerWrap = new DebuggerWrap(new CTreeItem('debugger').setKind(ETreeItemKind.Map));
            debuggerWrap.name = this.adapter;
            this.configurations.set(this.key, debuggerWrap);
        }
        return debuggerWrap;
    }

    /** Returns the definition selected in the preview, including unsaved registry edits. */
    private get selectedAdapter(): DebugAdapter | undefined {
        return this.adapters.find(adapter => adapter.name === this.adapter);
    }

    /** Creates a production model over the currently selected detached tree. */
    private model(): DebugAdapterSections {
        const adapter = this.selectedAdapter;
        return new DebugAdapterSections(adapter?.['user-interface'] ?? [], () => this.debugger, () => this.debugger,
            this.device, this.usedProcessors, undefined, adapter?.defaults);
    }

    /** Publishes production control visibility with action identities scoped to this preview session. */
    private prepare(): void {
        const model = this.model();
        const resolved = model.resolvedSections();
        const effectiveConfig = effectiveDebugConfiguration(resolved, this.debugger.object);
        const snapshot = this.presenter.prepare({
            identity: [this.uri, String(this.generation), this.key],
            adapter: this.adapter,
            adapters: this.adapters.map(adapter => adapter.name),
            processors: this.usedProcessors,
            startProcessor: '',
            autoUpdate: false,
            sections: model.presentSections(resolved),
            debugger: this.debugger,
        });
        const yaml = new CTreeItemYamlFile();
        const debuggerNode = this.debugger.item!.clone();
        retainActiveFields(debuggerNode, effectiveConfig);
        yaml.ensureRootItem().addChild(debuggerNode);
        this.generatedYaml = yaml.stringify();
        this.effectiveConfig = effectiveConfig;
        this.snapshot = snapshot;
    }

    /** Serializes the sandbox and effective expression inputs for inspection in the webview. */
    public state(): Omit<PreviewState, 'devices' | 'loading' | 'deviceError'> {
        const deviceContext = new JsonFile('');
        deviceContext.content = templateDevice(this.device);
        return {
            adapters: this.adapters.map(adapter => adapter.name),
            adapter: this.adapter,
            device: this.selectedDevice,
            deviceContext: deviceContext.stringify(),
            contextError: this.contextError,
            processors: this.processors,
            usedProcessors: this.usedProcessors,
            error: this.error,
            snapshot: this.snapshot,
            yaml: this.generatedYaml,
            context: JSON.stringify({
                device: templateDevice(this.device),
                processors: templateProcessors(this.device, this.usedProcessors),
                config: configWithDefaults(this.effectiveConfig, this.selectedAdapter?.defaults),
            }, null, 2),
        };
    }
}

/** Filters a cloned debugger tree by active keys, preserving stored scalar formatting and sequence order. */
function retainActiveFields(node: ITreeItem<CTreeItem>, active: unknown): void {
    if (node.isSequence() && Array.isArray(active)) {
        node.getChildren().forEach((entry, index) => retainActiveFields(entry, active[index]));
    } else if (node.isMap() && isRecord(active)) {
        node.removeChildrenNotInTags(Object.keys(active));
        for (const field of node.getChildren()) {
            retainActiveFields(field, active[field.getTag()!]);
        }
    }
}

/** Identifies JSON objects without accepting null or arrays. */
function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validates fields consumed by preview expansion while allowing additional device metadata. */
function validateDeviceContext(value: unknown): void {
    if (!isRecord(value)) {
        throw new Error('Device context must be a JSON object.');
    }
    if (value.id !== undefined && typeof value.id !== 'string') {
        throw new Error('Device id must be a string.');
    }
    const processors = value.processors;
    const validProcessors = Array.isArray(processors) && processors.every(processor => {
        if (!isRecord(processor)) {
            return false;
        }
        return processor.name === undefined || typeof processor.name === 'string';
    });
    if (processors !== undefined && !validProcessors) {
        throw new Error('Device processors must be an array of objects with optional string names.');
    }
    const trace = value.trace;
    if (trace === undefined) {
        return;
    }
    const traceError = 'Device trace must be an object with an optional serialwire boolean and tracebuffer array of objects.';
    if (!isRecord(trace)) {
        throw new Error(traceError);
    }
    const { serialwire, tracebuffer } = trace;
    const invalidSerialwire = serialwire !== undefined && typeof serialwire !== 'boolean';
    const validTracebuffer = Array.isArray(tracebuffer) && tracebuffer.every(isRecord);
    const invalidTracebuffer = tracebuffer !== undefined && !validTracebuffer;
    if (invalidSerialwire || invalidTracebuffer) {
        throw new Error(traceError);
    }
}
