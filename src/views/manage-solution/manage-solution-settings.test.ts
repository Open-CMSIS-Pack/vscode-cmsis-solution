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

import path from 'path';
import * as vscode from 'vscode';
import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { ETextFileResult, TextFile } from '@open-cmsis-pack/cmsis-common/text-file';
import { TestDataHandler } from '../../__test__/test-data';
import * as templates from '../../debug/debug-adapter-templates';
import { DebugAdaptersYamlFile } from '../../debug/debug-adapters-yaml-file';
import { csolutionServiceFactory } from '../../json-rpc/csolution-rpc-client.factory';
import { commandsProviderFactory } from '../../vscode-api/commands-provider.factories';
import { getMockWebViewManager } from '../__test__/mock-webview-manager';
import { ManageSolutionController } from './manage-solution-controller';
import { manageSolutionWebviewMainFactory } from './manage-solution-webview-main.factories';
import { OutgoingMessage, IncomingMessage } from './messages';
import { AdapterSnapshot, settingsSections } from './settings-contract';

/** Creates a host with the declarative registry and captures canonical action responses. */
async function setup() {
    const registry = new DebugAdaptersYamlFile();
    expect(await registry.load(path.join(__dirname, '../../../test-data/debug-adapters/declarative.yml'))).toBe(ETextFileResult.Success);
    const webview = getMockWebViewManager<OutgoingMessage>();
    const onEdit = jest.fn();
    const commandsProvider = commandsProviderFactory();
    const main = manageSolutionWebviewMainFactory({ webviewManager: webview, onEdit, commandsProvider });
    main.controller.csolutionService = csolutionServiceFactory();
    main.controller['debugAdaptersYmlFile'] = registry;
    main.controller.activeTargetTypeName = 'Target';
    main.controller.enableDebugger(true, 'CMSIS-DAP@pyOCD');
    const send = (message: OutgoingMessage) => main['handleMessage'](message);
    const messages = () => webview.sendMessage.mock.calls.map(([message]) => message as IncomingMessage);
    const latest = (): AdapterSnapshot => {
        const message = messages().filter(message => message.type === 'ADAPTER_SETTINGS' || message.type === 'SETTINGS_ACTION_RESULT').at(-1)!;
        return message.type === 'ADAPTER_SETTINGS' ? message.snapshot : (message as Extract<IncomingMessage, { type: 'SETTINGS_ACTION_RESULT' }>).result.snapshot;
    };
    let sequence = 0;
    const perform = (actionId: string, value?: string | number | boolean, snapshot = latest()) => send({ type: 'SETTINGS_ACTION', request: {
        contextId: snapshot.contextId, revision: snapshot.revision, requestId: `request-${++sequence}`, actionId, value,
    } });
    await send({ type: 'GET_ADAPTER_SETTINGS' });
    return { main, webview, onEdit, send, messages, latest, perform, commandsProvider };
}

/** Configures a file field for host-side file picker tests. */
async function setupFileSettings(pathType?: 'absolute' | 'relative') {
    const host = await setup();
    host.main.controller.csolutionYml.fileName = path.join(path.sep, 'solution', 'test.csolution.yml');
    const registry = host.main.controller['debugAdaptersYmlFile']!;
    registry.rootItem = new CTreeItem('');
    registry.rootItem.fromObject({ 'debug-adapters': [{ name: 'Files', template: 'unused.adapter.json', 'user-interface': [{
        section: 'Inputs', options: [{ name: 'Image', 'yml-node': 'image', type: 'file', 'path-type': pathType }],
    }] }] });
    host.main.controller.setSelectedDebugger('Files');
    await host.send({ type: 'GET_ADAPTER_SETTINGS' });
    const field = host.latest().sections[0].fields[0];
    if (field.type !== 'file') {
        throw new Error('Expected file field');
    }
    return { ...host, field };
}

describe('registry-driven settings actions', () => {
    const testData = new TestDataHandler();

    afterAll(() => testData.dispose());

    afterEach(() => {
        jest.clearAllMocks();
        jest.mocked(vscode.window.showOpenDialog).mockReset();
    });

    it('applies only visible top-level option defaults when selecting a debugger', async () => {
        const { main } = await setup();
        const registry = main.controller['debugAdaptersYmlFile']!;
        registry.rootItem = new CTreeItem('');
        registry.rootItem.fromObject({ 'debug-adapters': [{ name: 'Channels', template: 'unused.adapter.json', 'user-interface': [{
            section: 'General', options: [
                { name: 'Port', type: 'number', 'yml-node': 'port', default: 3333, condition: '${{ entry.mode === "server" }}' },
                { name: 'Mode', type: 'string', 'yml-node': 'mode', default: 'stdio' },
            ],
        }] }] });

        main.controller.setSelectedDebugger('Channels');
        expect(main.controller.activeDebugger?.object).toEqual({ name: 'Channels', mode: 'stdio' });
        main.controller.customDebugAdapterDefaults = { Channels: { mode: 'server' } };
        main.controller.setSelectedDebugger('Channels');
        expect(main.controller.activeDebugger?.object).toEqual({ name: 'Channels', mode: 'server', port: 3333 });
    });

    it('routes anonymous root and nested groups by declaration index while sharing parent storage', async () => {
        const { main, send, latest, perform } = await setup();
        const registry = main.controller['debugAdaptersYmlFile']!;
        registry.rootItem = new CTreeItem('');
        registry.rootItem.fromObject({ 'debug-adapters': [{
            name: 'Layout', template: 'unused.json', 'user-interface': [
                { options: [{ name: 'First', type: 'string', 'yml-node': 'first', default: 'one' }] },
                { section: null, options: [{ name: 'Second', type: 'string', 'yml-node': 'second', default: 'two' }] },
                { section: 'Section[0]', 'yml-node': 'section[0]', subsections: [
                    { options: [{ name: 'Third', type: 'string', 'yml-node': 'third' }] },
                    { section: '', options: [{ name: 'Fourth', type: 'string', 'yml-node': 'fourth' }] },
                ] },
            ],
        }] });
        main.controller.setSelectedDebugger('Layout');
        await send({ type: 'GET_ADAPTER_SETTINGS' });
        const [first, second, parent] = latest().sections;
        expect(new Set([first.id, second.id, parent.id]).size).toBe(3);
        await perform(second.fields[0].editAction!, 'updated');
        await perform(parent.children[1].fields[0].editAction!, 'nested');
        expect(latest().sections[1].id).toBe(second.id);
        expect(main.controller.activeDebugger?.object).toEqual({
            name: 'Layout', first: 'one', second: 'updated', 'section[0]': { fourth: 'nested' },
        });
    });

    it('checks a selected entry against the other maps in its own sequence', async () => {
        const { main, send, latest, perform } = await setup();
        const registry = main.controller['debugAdaptersYmlFile']!;
        registry.rootItem = new CTreeItem('');
        registry.rootItem.fromObject({ 'debug-adapters': [{
            name: 'Ports', template: 'unused.json', 'user-interface': [{
                section: 'Ports', 'yml-node': { name: 'ports', kind: 'sequence' }, subsections: [{
                    section: 'Port', 'yml-node': { name: 'id', value: ['a', 'b'] }, options: [{
                        name: 'Number', type: 'number', 'yml-node': 'port',
                        validation: '${{ siblings.filter(s => s.port === value).length === 1 }}',
                    }, {
                        name: 'Peer', type: 'string', 'yml-node': 'peer', default: '${{ siblings.length.toString() }}',
                        condition: '${{ siblings.some(s => s !== entry && s.port === entry.port) }}',
                    }],
                }],
            }],
        }] });
        main.controller.setSelectedDebugger('Ports');
        main.controller.activeDebugger!.object = { name: 'Ports', ports: [{ id: 'a', port: 3 }, { id: 'b', port: '0x03' }] };
        await send({ type: 'GET_ADAPTER_SETTINGS' });
        for (const child of latest().sections[0].children) {
            expect(child.fields.map(field => field.label)).toEqual(['Number', 'Peer']);
            expect(child.fields[0].warning).toBe('Invalid value.');
            expect(child.fields[1].value).toBe('2');
        }
        await perform(latest().sections[0].children[1].fields[0].editAction!, 4);
        for (const child of latest().sections[0].children) {
            expect(child.fields.map(field => field.label)).toEqual(['Number']);
            expect(child.fields[0].warning).toBeUndefined();
        }
    });

    it('expands once per validation, mutation and updated snapshot for a file edit', async () => {
        const { perform, field, messages } = await setupFileSettings();
        const expansion = jest.spyOn(templates, 'expandAdapterSections');
        try {
            await perform(field.editAction!, 'new.bin');
            const update = messages().filter(message => message.type === 'ADAPTER_SETTINGS').at(-1)!;
            expect(messages().at(-1)).toMatchObject({ result: { status: 'applied', snapshot: update.snapshot } });
            expect(expansion).toHaveBeenCalledTimes(3);
        } finally {
            expansion.mockRestore();
        }
    });

    it.each([false, true])('saves a preceding field edit when the model starts dirty: %s', async initiallyDirty => {
        const { main, perform, field } = await setupFileSettings();
        const controller = main.controller;
        controller.csolutionYml.text = controller.csolutionYml.stringify();
        controller.cmsisJsonFile.text = controller.cmsisJsonFile.stringify();
        if (initiallyDirty) {
            controller.csolutionYml.text += '\n';
        }
        const savedPaths: unknown[] = [];
        jest.spyOn(controller, 'saveSolution').mockImplementation(async () => {
            savedPaths.push(controller.activeDebugger?.getValue('image'));
            return true;
        });

        const editing = perform(field.editAction!, 'new.bin');
        const saving = main.saveChanges();
        await Promise.all([editing, saving]);

        expect(savedPaths).toEqual(['new.bin']);
    });

    it('serializes undo/redo with a pending field edit without spanning the restoration in its undo entry', async () => {
        const { main, perform, latest, onEdit, field } = await setupFileSettings();
        await perform(field.editAction!, 'restored.bin');
        const restored = main.getSolutionSnapshot();
        await perform(field.editAction!, 'current.bin');
        onEdit.mockClear();
        const editing = perform(field.editAction!, 'queued.bin');
        const undoing = main.applySnapshot(restored);
        await Promise.all([editing, undoing]);

        expect(latest().sections[0].fields[0].value).toBe('restored.bin');
        expect(onEdit).toHaveBeenCalledTimes(1);
        const [, before, after] = onEdit.mock.calls[0];
        expect(before.targets[0].targetSets[0].debugger.image).toBe('current.bin');
        expect(after.targets[0].targetSets[0].debugger.image).toBe('queued.bin');
        await main.applySnapshot(after);
        expect(latest().sections[0].fields[0].value).toBe('queued.bin');
        expect(onEdit).toHaveBeenCalledTimes(1);
    });

    it('opens the canonical path after a preceding edit and reuses device information', async () => {
        const { main, perform, latest, onEdit, field, commandsProvider } = await setupFileSettings();
        await perform(field.editAction!, 'old.bin');
        const file = latest().sections[0].fields[0];
        if (file.type !== 'file' || !file.openAction) {
            throw new Error('Expected an Open action for the configured file');
        }
        onEdit.mockClear();
        const service = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                success: true, device: { id: 'TestDevice', processors: [] },
            }),
        });
        main.controller.csolutionService = service;
        main.controller.activeTargetTypeWrap!.device = 'TestDevice';
        await main.sendContextData();
        const editing = perform(field.editAction!, 'new.bin');
        const opening = perform(file.openAction);
        await Promise.all([editing, opening]);

        expect(commandsProvider.executeCommand).toHaveBeenCalledWith('vscode.open', vscode.Uri.file('/solution/new.bin'));
        expect(onEdit).toHaveBeenCalledTimes(1);
        expect(service.getDeviceInfo).toHaveBeenCalledTimes(1);
    });

    it('refreshes device information on a target-set change and its undo/redo even when the device stays the same', async () => {
        const { main, send } = await setup();
        main.controller.activeTargetTypeWrap!.device = 'TestDevice';
        main.controller.csolutionYml.ensureTargetTypeAndSet('Target', 'Other');
        const service = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                success: true, device: { id: 'TestDevice', processors: [{ name: 'Core', core: 'Cortex-M0' }] },
            }),
        });
        main.controller.csolutionService = service;
        await main.sendContextData();
        const before = main.getSolutionSnapshot();

        await send({ type: 'SET_SELECTED_TARGET', target: 'Target', set: 'Other' });
        const after = main.getSolutionSnapshot();
        expect(service.getDeviceInfo).toHaveBeenCalledTimes(2);
        expect(main.controller.availableCoreNames).toEqual(['Core']);
        await main.applySnapshot(before);
        expect(service.getDeviceInfo).toHaveBeenCalledTimes(3);
        await main.applySnapshot(after);
        expect(service.getDeviceInfo).toHaveBeenCalledTimes(4);
        expect(service.getDeviceInfo).toHaveBeenLastCalledWith({ id: 'TestDevice' });
    });

    it('discards a file selection overtaken by undo during Browse validation', async () => {
        const { main, perform, latest, messages, onEdit, field } = await setupFileSettings();
        await perform(field.editAction!, 'restored.bin');
        const restored = main.getSolutionSnapshot();
        await perform(field.editAction!, 'current.bin');
        jest.mocked(vscode.window.showOpenDialog).mockResolvedValue([vscode.Uri.file('/chosen/obsolete.bin')]);

        const browsing = perform(field.browseAction!);
        const undoing = main.applySnapshot(restored);
        await Promise.all([browsing, undoing]);

        expect(latest().sections[0].fields[0].value).toBe('restored.bin');
        expect(onEdit).toHaveBeenCalledTimes(2);
        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').at(-1))
            .toMatchObject({ result: { status: 'rejected' } });
    });

    it('continues processing settings after an earlier queued mutation fails', async () => {
        const { main, perform, latest, messages, field } = await setupFileSettings();
        jest.spyOn(main.controller, 'applySettingsAction').mockImplementationOnce(() => {
            throw new Error('Edit failed');
        });

        const failed = perform(field.editAction!, 'failed.bin');
        const succeeding = perform(field.editAction!, 'new.bin');
        await Promise.all([failed, succeeding]);

        expect(latest().sections[0].fields[0].value).toBe('new.bin');
        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').map(message => message.result.status))
            .toEqual(['rejected', 'applied']);
    });

    it('preserves the start processor in published settings and undo/redo snapshots when switching adapters', async () => {
        const { main, latest, perform, send, onEdit, messages } = await setup();
        main.controller.activeTargetTypeWrap!.device = 'Vendor::DualCore';
        main.controller.csolutionService = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                device: { processors: [{ name: 'CM4', core: 'Cortex-M4' }, { name: 'CM7', core: 'Cortex-M7' }] },
            }),
        });
        main.controller.activeDebugger!.startPname = 'CM7';
        await main.controller.getAvailableCoreNames();
        await send({ type: 'GET_ADAPTER_SETTINGS' });
        const before = main.getSolutionSnapshot();

        await perform(latest().header.selectAdapterAction!, 'Without sections');

        const after = main.getSolutionSnapshot();
        expect(main.controller.activeDebugger?.object).toEqual({ name: 'Without sections', 'start-pname': 'CM7' });
        expect(latest().header).toMatchObject({ selectedAdapter: 'Without sections', selectedProcessor: 'CM7' });
        expect(messages()).toContainEqual({ type: 'DATA_CONTEXT_SELECTION', data: expect.objectContaining({ usedCoreNames: ['CM4', 'CM7'] }) });
        expect(onEdit).toHaveBeenCalledTimes(1);
        expect(onEdit).toHaveBeenCalledWith('UPDATE_ADAPTER_SETTINGS', before, after);

        await main.applySnapshot(before);
        expect(main.controller.activeDebugger?.startPname).toBe('CM7');
        expect(latest().header.selectedAdapter).toBe('CMSIS-DAP@pyOCD');
        await main.applySnapshot(after);
        expect(main.getSolutionSnapshot()).toEqual(after);
        expect(latest().header.selectedProcessor).toBe('CM7');
    });

    it('enables compact unnamed Telnet settings with custom defaults and restores edits through undo/redo', async () => {
        const { main, latest, perform, send } = await setup();
        main.controller.customDebugAdapterDefaults = { 'CMSIS-DAP@pyOCD': { 'stdio.mode': 'console' } };
        await send({ type: 'GET_ADAPTER_SETTINGS' });
        const stdio = () => latest().sections.find(section => section.label === 'Telnet')!;
        const initialChildId = stdio().children[0].id;
        expect(stdio()).toMatchObject({ selected: false, children: [{ label: '', collapsible: false, disabled: true }] });
        expect(main.controller.activeDebugger?.object).not.toHaveProperty('stdio');

        await perform(stdio().toggleAction!, true);
        expect(stdio().children[0]).toMatchObject({ id: initialChildId, fields: [{ value: 'console', disabled: false }] });
        expect(main.controller.activeDebugger?.object).toMatchObject({ stdio: [{ mode: 'console' }] });
        const enabled = main.getSolutionSnapshot();
        await perform(stdio().children[0].fields[0].editAction!, 'file');
        const edited = main.getSolutionSnapshot();
        expect(main.controller.activeDebugger?.object).toMatchObject({ stdio: [{ mode: 'file' }] });

        await main.applySnapshot(enabled);
        expect(stdio().children[0]).toMatchObject({ id: initialChildId, fields: [{ value: 'console' }] });
        await main.applySnapshot(edited);
        expect(stdio().children[0].fields[0].value).toBe('file');
        await perform(stdio().toggleAction!, false);
        expect(main.controller.activeDebugger?.object).not.toHaveProperty('stdio');
        expect(stdio().children[0]).toMatchObject({ id: initialChildId, disabled: true });
    });

    it.each([false, true])('edits the effective standard I/O key with a legacy configuration (both keys: %s)', async bothKeys => {
        const { main, latest, perform, send } = await setup();
        const debuggerWrap = main.controller.activeDebugger!;
        const telnet = [{ mode: 'console' }];
        debuggerWrap.object = {
            name: 'CMSIS-DAP@pyOCD',
            telnet,
            ...(bothKeys && { stdio: [{ mode: 'server' }] }),
        };
        await send({ type: 'GET_ADAPTER_SETTINGS' });

        const section = latest().sections.find(item => item.label === 'Telnet')!;
        const field = section.children[0].fields[0];
        expect(section.selected).toBe(true);
        expect(field.value).toBe(bothKeys ? 'server' : 'console');
        await perform(field.editAction!, 'file');

        const edited = [{ mode: 'file' }];
        expect(debuggerWrap.object).toEqual({
            name: 'CMSIS-DAP@pyOCD',
            telnet: bothKeys ? telnet : edited,
            ...(bothKeys && { stdio: edited }),
        });
        const updated = latest().sections.find(item => item.label === 'Telnet')!;
        await perform(updated.toggleAction!, false);
        expect(debuggerWrap.object).toEqual({ name: 'CMSIS-DAP@pyOCD' });
    });

    it('writes the typed value of a scalar, named, or value-only enum choice', async () => {
        const { main, latest, perform, send } = await setup();
        const registry = main.controller['debugAdaptersYmlFile']!;
        registry.rootItem = new CTreeItem('');
        registry.rootItem.fromObject({ 'debug-adapters': [{
            name: 'Modes',
            template: 'unused.adapter.json',
            'user-interface': [{
                section: 'Modes',
                options: [{
                    name: 'Mode',
                    type: 'enum',
                    'yml-node': 'mode',
                    default: false,
                    values: ['auto', false, { name: 'On', value: true }, { name: 'Literal', value: 'true' }, { name: 'monitor' }, { value: 0 }, { name: 'TCP server', value: 'server', description: 'TCP' }],
                }],
            }],
        }] });
        main.controller.setSelectedDebugger('Modes');
        await send({ type: 'GET_ADAPTER_SETTINGS' });

        const field = latest().sections[0].fields[0];
        expect(main.controller.activeDebugger?.object).toEqual({ name: 'Modes', mode: false });
        if (field.type !== 'enum') {
            throw new Error('Expected enum field');
        }
        expect(field.choices.map(choice => choice.label)).toEqual(['auto', 'false', 'On', 'Literal', 'monitor', '0', 'TCP server']);
        expect(field.choices[6].description).toBe('TCP');
        expect(field.value).toBe(field.choices[1].value);
        expect(field.choices[2].value).not.toBe(field.choices[3].value);
        const storedValues = ['auto', false, true, 'true', 'monitor', 0, 'server'];
        for (const [index, stored] of storedValues.entries()) {
            await perform(field.editAction!, field.choices[index].value);
            expect(main.controller.activeDebugger?.object).toEqual({ name: 'Modes', mode: stored });
            expect(latest().sections[0].fields[0].value).toBe(field.choices[index].value);
        }
    });

    it('migrates and edits one processor’s RTT channels while preserving comments through undo, redo and reload', async () => {
        const { main, latest, perform, send, onEdit, messages } = await setup();
        const controller = main.controller;
        const solution = new TextFile(path.join(testData.tmpDir, 'channels.csolution.yml'));
        solution.text = `solution:
  target-types:
    - type: Target
      device: Vendor::DualCore
      target-set:
        - set:
          debugger:
            name: CMSIS-DAP@pyOCD
            rtt:
              - pname: CM4
                control-block:
                  address: '0x20000000' # Control block comment
                channel:
                  number: 0x04 # Legacy channel comment
                  custom: preserve
              - pname: CM7
                channel:
                  - number: 1 # Other processor comment
`;
        expect(await solution.save()).toBe(ETextFileResult.Success);
        controller.csolutionService = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                device: { processors: [{ name: 'CM4', core: 'Cortex-M4' }, { name: 'CM7', core: 'Cortex-M7' }] },
            }),
        });
        expect(await controller.loadSolution(solution.fileName)).toBe(ETextFileResult.Success);
        await controller.getAvailableCoreNames();
        await send({ type: 'GET_ADAPTER_SETTINGS' });

        /** Returns the repeatable Channel section for the selected processor. */
        const channel = (processor: string) => settingsSections(latest().sections.find(section => section.label === 'RTT')!.children
            .filter(section => section.label === processor)).find(section => section.label === 'Channel')!;
        expect(channel('CM4').children.map(entry => entry.fields[0].value)).toEqual(['0x04']);
        await perform(channel('CM4').appendAction!);
        expect(channel('CM4').children.map(entry => entry.fields[0].value)).toEqual(['0x04', 5]);
        await perform(channel('CM7').appendAction!);
        expect(channel('CM7').children.map(entry => entry.fields[0].value)).toEqual([1, 2]);
        await perform(channel('CM7').children[1].removeAction!);
        controller.customDebugAdapterDefaults = { 'CMSIS-DAP@pyOCD': { 'rtt.channel.number': 4 } };
        await send({ type: 'GET_ADAPTER_SETTINGS' });
        await perform(channel('CM4').appendAction!);
        const [legacy, second, third] = channel('CM4').children;
        expect([legacy, second, third].map(entry => entry.fields[0].value)).toEqual(['0x04', 5, 4]);
        expect(second.fields.some(field => field.label === 'TCP port')).toBe(false);
        await perform(second.fields[1].editAction!, 'systemview-server');
        const port = channel('CM4').children[1].fields.find(field => field.label === 'TCP port')!;
        expect(port.warning).toBe('Enter a TCP port between 1 and 65535.');
        await perform(port.editAction!, 4444);
        expect(channel('CM4').children[1].fields.find(field => field.label === 'TCP port')?.warning).toBeUndefined();
        await perform(second.fields[1].editAction!, 'file');
        expect(channel('CM4').children[1].fields.some(field => field.label === 'TCP port')).toBe(false);
        await perform(third.fields[0].editAction!, '0x07');
        const channelNode = controller.activeDebugger?.getSection(['rtt', { name: 'pname', value: 'CM4' }, 'channel'])?.item;
        channelNode?.childAtIndex(1)?.getChild('mode')?.setProperty('comments', { comment: ' Removed entry comment' });

        const secondFile = second.fields.find(field => field.label === 'Input file');
        expect(secondFile?.type).toBe('file');
        if (secondFile?.type !== 'file') {
            throw new Error('Expected a file field');
        }
        let markDialogOpened!: () => void;
        let completeDialog!: (files: vscode.Uri[]) => void;
        const dialogOpened = new Promise<void>(resolve => {
            markDialogOpened = resolve;
        });
        const dialogResult = new Promise<vscode.Uri[]>(resolve => {
            completeDialog = resolve;
        });
        jest.mocked(vscode.window.showOpenDialog).mockImplementation(() => {
            markDialogOpened();
            return dialogResult;
        });
        const browsing = perform(secondFile.browseAction!);
        await dialogOpened;
        await perform(second.removeAction!);
        completeDialog([vscode.Uri.file(path.join(testData.tmpDir, 'obsolete.bin'))]);
        await browsing;

        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').at(-1))
            .toMatchObject({ result: { status: 'rejected' } });
        expect(channel('CM4').children.map(entry => entry.id)).toEqual([legacy.id, third.id]);
        expect(channel('CM7').children.map(entry => entry.fields[0].value)).toEqual([1]);
        const [, before, after] = onEdit.mock.calls.at(-1)!;
        await main.applySnapshot(before);
        expect(channel('CM4').children.map(entry => entry.fields[1].value)).toEqual(['stdio', 'file', 'stdio']);
        expect(controller.csolutionYml.stringify()).toContain('number: 0x04 # Legacy channel comment');
        expect(controller.csolutionYml.stringify()).toContain('mode: file # Removed entry comment');
        await main.applySnapshot(after);
        expect(channel('CM4').children.map(entry => entry.fields[0].value)).toEqual(['0x04', '0x07']);
        expect(controller.csolutionYml.stringify()).not.toContain('# Removed entry comment');

        expect(await controller.csolutionYml.save()).toBe(ETextFileResult.Success);
        expect(await solution.load()).toBe(ETextFileResult.Success);
        expect(solution.text).toContain('number: 0x04 # Legacy channel comment');
        expect(solution.text).toContain('# Control block comment');
        expect(solution.text).toContain('number: 1 # Other processor comment');
        const reloaded = new ManageSolutionController();
        reloaded.csolutionService = controller.csolutionService;
        reloaded['debugAdaptersYmlFile'] = controller['debugAdaptersYmlFile'];
        expect(await reloaded.loadSolution(solution.fileName)).toBe(ETextFileResult.Success);
        expect(reloaded.activeDebugger?.item?.getChild('rtt')?.toObject()).toEqual([
            { pname: 'CM4', 'control-block': { address: '0x20000000' }, channel: [{ number: '0x04', custom: 'preserve' }, { number: '0x07', mode: 'stdio' }] },
            { pname: 'CM7', channel: [{ number: 1 }] },
        ]);
    });

    it('adds, edits, disables and removes trace through opaque actions and restores undo/redo snapshots', async () => {
        const { main, latest, perform, onEdit, messages } = await setup();
        const trace = () => latest().sections.find(section => section.label === 'Trace')!;
        expect(trace()).toMatchObject({ childCount: 0, selected: undefined, children: [] });
        await perform(trace().addActions.find(action => action.label === 'Serial Wire')!.action);
        const source = () => trace().children.find(section => section.label === 'Serial Wire')!;
        expect(source()).toMatchObject({ selected: true });
        await perform(source().fields[0].editAction!, 64.7);
        expect(main.controller.activeDebugger?.getSection(['trace', 'swo-uart'])?.item?.getChild('input-clock')?.toObject()).toBe(0);
        await perform(source().fields[0].editAction!, 64);
        expect(main.controller.activeDebugger?.getSection(['trace', 'swo-uart'])?.item?.getChild('input-clock')?.toObject()).toBe(64000);
        await perform(source().toggleAction!, false);
        expect(source().selected).toBe(false);
        expect(trace().childCount).toBe(1);
        const disabled = main.getSolutionSnapshot();
        await perform(source().removeAction!);
        expect(trace().children).toEqual([]);
        const removed = main.getSolutionSnapshot();
        await main.applySnapshot(disabled);
        expect(main.controller.activeDebugger?.getSection(['trace', 'swo-uart'])?.getValue('mode')).toBe('off');
        await main.applySnapshot(removed);
        expect(main.controller.activeDebugger?.getSection(['trace', 'swo-uart'])).toBeUndefined();
        expect(onEdit).toHaveBeenCalledTimes(4);
        expect(messages()).toContainEqual({ type: 'IS_DIRTY', data: true });
        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').map(message => message.result.status))
            .toEqual(['applied', 'rejected', 'applied', 'applied', 'applied']);
    });

    it('rejects stale Add and enable actions when protocol changes and restores conditions with undo/redo', async () => {
        const { main, latest, perform, messages } = await setup();
        const trace = () => latest().sections.find(section => section.label === 'Trace')!;
        const source = () => trace().children.find(section => section.label === 'Serial Wire')!;
        const initial = latest();
        const add = trace().addActions.find(action => action.label === 'Serial Wire')!.action;
        await perform(add);
        const swd = main.getSolutionSnapshot();
        const protocol = latest().sections.flatMap(section => section.fields).find(field => field.label === 'Protocol')!;
        await perform(protocol.editAction!, 'jtag');
        expect(source().warning).toBe('Serial Wire trace requires device support and SWD.');
        await perform(add, undefined, initial);
        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').at(-1)).toMatchObject({ result: { status: 'rejected' } });
        const snapshot = latest();
        const toggle = source().toggleAction!;
        await perform(toggle, true, snapshot);
        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').at(-1)).toMatchObject({ result: { status: 'rejected' } });
        await perform(toggle, false);
        expect(source()).toMatchObject({ selected: false, toggleAction: undefined });
        const jtag = main.getSolutionSnapshot();
        await main.applySnapshot(swd);
        expect(source()).toMatchObject({ selected: true, warning: undefined });
        await main.applySnapshot(jtag);
        expect(source()).toMatchObject({ selected: false, warning: 'Serial Wire trace requires device support and SWD.' });
        await perform(source().removeAction!);
        expect(trace().addActions.map(action => action.label)).not.toContain('Serial Wire');
    });

    it('rejects stale context and unknown actions and keeps debugger state out of browser table snapshots', async () => {
        const { main, latest, perform, send, onEdit, messages } = await setup();
        const snapshot = latest();
        await perform('unknown');
        await perform(snapshot.sections[0].fields[0].editAction!, 3, { ...snapshot, contextId: 'stale' });
        expect(onEdit).not.toHaveBeenCalled();
        const results = messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT');
        expect(results.map(message => message.result.status)).toEqual(['rejected', 'rejected']);
        await send({ type: 'GET_CONTEXT_SELECTION_DATA' });
        const table = messages().find(message => message.type === 'DATA_CONTEXT_SELECTION');
        if (table?.type !== 'DATA_CONTEXT_SELECTION') throw new Error('Missing table snapshot');
        expect(table.data.targets.flatMap(target => target.targetSets ?? []).every(set => !('debugger' in set))).toBe(true);
        const before = main.controller.activeDebugger?.object;
        await send({ type: 'SET_SELECTED_CONTEXTS', data: table.data });
        expect(main.controller.activeDebugger?.object).toEqual(before);
    });

    it.each([
        { pathType: undefined, expected: 'images/selected.bin' },
        { pathType: 'absolute' as const, expected: '/solution/images/selected.bin' },
    ])('applies a selected file using the $pathType path binding', async ({ pathType, expected }) => {
        const { latest, perform, messages, onEdit, field } = await setupFileSettings(pathType);
        const selected = vscode.Uri.file(path.join(path.sep, 'solution', 'images', 'selected.bin'));
        jest.mocked(vscode.window.showOpenDialog).mockResolvedValue([selected]);

        await perform(field.browseAction!);

        expect(latest().sections[0].fields[0].value).toBe(expected);
        expect(onEdit).toHaveBeenCalledTimes(1);
        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').at(-1)).toMatchObject({
            result: { status: 'applied' },
        });
    });

    it.each(['cancel', 'manual', 'failure'] as const)('acknowledges file picker %s without overwriting newer edits', async outcome => {
        const { latest, perform, messages, onEdit, field } = await setupFileSettings();
        let finish: (value: vscode.Uri[] | undefined) => void = () => undefined;
        let opened: () => void = () => undefined;
        const dialogOpened = new Promise<void>(resolve => { opened = resolve; });
        jest.mocked(vscode.window.showOpenDialog).mockImplementation(() => {
            opened();
            if (outcome === 'failure') return Promise.reject(new Error('Dialog failed'));
            return new Promise(resolve => { finish = resolve; });
        });
        const pending = perform(field.browseAction!);
        await dialogOpened;
        if (outcome === 'manual') await perform(field.editAction!, 'newer.bin');
        finish(outcome === 'cancel' ? undefined : [vscode.Uri.file('/chosen/older.bin')]);
        await pending;
        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').at(-1)).toMatchObject({
            result: { status: outcome === 'cancel' ? 'cancelled' : 'rejected' },
        });
        expect(onEdit).toHaveBeenCalledTimes(outcome === 'manual' ? 1 : 0);
        if (outcome === 'manual') expect(latest().sections[0].fields[0].value).toBe('newer.bin');
    });

    it('discards a delayed file selection after undo restores the same context', async () => {
        const { main, latest, perform, messages, onEdit, field } = await setupFileSettings();
        await perform(field.editAction!, 'restored.bin');
        const restored = main.getSolutionSnapshot();
        await perform(field.editAction!, 'current.bin');

        let finish: (value: vscode.Uri[] | undefined) => void = () => undefined;
        let opened: () => void = () => undefined;
        const dialogOpened = new Promise<void>(resolve => { opened = resolve; });
        jest.mocked(vscode.window.showOpenDialog).mockImplementation(() => {
            opened();
            return new Promise(resolve => { finish = resolve; });
        });

        const pending = perform(field.browseAction!);
        await dialogOpened;
        await main.applySnapshot(restored);
        finish([vscode.Uri.file('/chosen/obsolete.bin')]);
        await pending;

        expect(latest().sections[0].fields[0].value).toBe('restored.bin');
        expect(onEdit).toHaveBeenCalledTimes(2);
        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').at(-1)).toMatchObject({
            result: { status: 'rejected' },
        });
    });

    it('discards a delayed file selection after switching context', async () => {
        const { main, perform, messages, field } = await setupFileSettings();
        let finish: (value: vscode.Uri[] | undefined) => void = () => undefined;
        let opened: () => void = () => undefined;
        const dialogOpened = new Promise<void>(resolve => { opened = resolve; });
        jest.mocked(vscode.window.showOpenDialog).mockImplementation(() => {
            opened();
            return new Promise(resolve => { finish = resolve; });
        });
        const pending = perform(field.browseAction!);
        await dialogOpened;
        expect(vscode.window.showOpenDialog).toHaveBeenCalledTimes(1);
        main.controller.setActiveTargetSet('Other', undefined);
        await main['handleMessage']({ type: 'GET_ADAPTER_SETTINGS' });
        finish([vscode.Uri.file('/chosen/image.bin')]);
        await pending;
        expect(main.controller.activeDebugger).toBeUndefined();
        expect(messages().filter(message => message.type === 'SETTINGS_ACTION_RESULT').at(-1)).toMatchObject({ result: { status: 'rejected' } });
    });
});
