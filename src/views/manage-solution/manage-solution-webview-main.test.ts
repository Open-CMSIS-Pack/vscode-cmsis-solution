/**
 * Copyright 2023-2026 Arm Limited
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

/* eslint-disable @typescript-eslint/no-explicit-any */

import 'jest';
import * as path from 'path';
import * as vscode from 'vscode';
import * as manifest from '../../manifest';
import { URI } from 'vscode-uri';
import { waitTimeout } from '../../__test__/test-waits';
import { commandsProviderFactory } from '../../vscode-api/commands-provider.factories';
import { getMockWebViewManager, MockWebviewManager } from '../__test__/mock-webview-manager';
import { manageSolutionWebviewMainFactory } from './manage-solution-webview-main.factories';
import { ManageSolutionController } from './manage-solution-controller';
import { solutionDataFactory } from './view/state/manage-solution-state.factories';
import { solutionManagerFactory } from '../../solutions/solution-manager.factories';
import * as Messages from './messages';
import { SolutionLoadStateChangeEvent } from '../../solutions/solution-manager';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';
import { configurationProviderFactory } from '../../vscode-api/configuration-provider.factories';
import { csolutionFactory } from '../../solutions/csolution.factory';
import { csolutionServiceFactory } from '../../json-rpc/csolution-rpc-client.factory';
import { DebugAdapter, DebugAdaptersYamlFile } from '../../debug/debug-adapters-yaml-file';

// Helper for firing a message and waiting (now inside describe, uses local webviewManager)
describe('ContextSelectionWebviewMain', () => {
    let context: { subscriptions: vscode.Disposable[], extensionPath: string };
    let webviewManager: MockWebviewManager<Messages.OutgoingMessage>;

    const originalConsoleError = console.error;
    beforeAll(() => { console.error = () => { }; });
    afterAll(() => { console.error = originalConsoleError; });

    async function fireAndWait(type: string, payload?: object) {
        webviewManager.didReceiveMessageEmitter.fire({ type: type as any, ...(payload || {}) });
        await waitTimeout();
    }

    function expectOpenedFilePath(
        commandsProvider: ReturnType<typeof commandsProviderFactory>,
        filePath: string
    ) {
        const openCall = commandsProvider.executeCommand.mock.calls.find(
            ([command]) => command === 'vscode.open'
        );
        expect(openCall).toBeDefined();

        const [, openedUri] = openCall!;
        const normalizedUriPath = (openedUri as URI).path.replace(/\\/g, '/');
        const expectedSuffix = `/${filePath.replace(/\\/g, '/').replace(/^\/+/, '')}`;

        expect((openedUri as URI).scheme).toBe('file');
        expect(normalizedUriPath.endsWith(expectedSuffix)).toBe(true);
    }

    function expectOpenedAbsoluteFilePath(
        commandsProvider: ReturnType<typeof commandsProviderFactory>,
        filePath: string
    ) {
        const openCall = commandsProvider.executeCommand.mock.calls.find(
            ([command]) => command === 'vscode.open'
        );
        expect(openCall).toBeDefined();

        const [, openedUri] = openCall!;
        const actualPath = (openedUri as URI).path.replace(/\\/g, '/').toLowerCase();
        const expectedPath = URI.file(filePath).path.replace(/\\/g, '/').toLowerCase();

        expect((openedUri as URI).scheme).toBe('file');
        expect(actualPath).toBe(expectedPath);
    }

    beforeEach(async () => {
        context = { subscriptions: [], extensionPath: '' };
        webviewManager = getMockWebViewManager<Messages.OutgoingMessage>();
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    it('calls webviewManager.activate', async () => {
        const main = manageSolutionWebviewMainFactory({ webviewManager });
        const activateSpy = jest.spyOn(webviewManager, 'activate');

        await main.activate(context as unknown as vscode.ExtensionContext);

        expect(activateSpy).toHaveBeenCalled();
    });

    it('sends selected context data on GET_CONTEXT_SELECTION_DATA', async () => {
        const configurationProvider = configurationProviderFactory();
        const main = manageSolutionWebviewMainFactory({
            webviewManager,
            configurationProvider
        });
        await main.activate(context as unknown as vscode.ExtensionContext);

        await fireAndWait('GET_CONTEXT_SELECTION_DATA');

        expect(webviewManager.sendMessage).toHaveBeenCalledWith({
            type: 'DATA_CONTEXT_SELECTION',
            data: main.controller.solutionData
        });
    });

    describe('unlinking', () => {
        it('removes an image via controller when UNLINK_IMAGE received', async () => {
            const main = manageSolutionWebviewMainFactory({
                webviewManager
            });
            await main.activate(context as vscode.ExtensionContext);

            main.controller.activeTargetSetWrap.addImage('path/to/image.bin');
            main.controller.activeTargetSetWrap.addImage('another/image.bin');
            const initial = main.controller.activeTargetSetWrap.imageNames;
            expect(initial).toEqual(['another/image.bin', 'path/to/image.bin']);

            await fireAndWait('UNLINK_IMAGE', { image: 'path/to/image.bin' });

            const remaining = main.controller.activeTargetSetWrap.imageNames;
            expect(remaining).toEqual(['another/image.bin']);
        });

        it('does nothing if image does not exist', async () => {
            const main = manageSolutionWebviewMainFactory({
                webviewManager
            });
            main.controller.activeTargetSetWrap.addImage('only/image.bin');
            await main.activate(context as vscode.ExtensionContext);

            await fireAndWait('UNLINK_IMAGE', { image: 'missing/image.bin' });

            const remaining = main.controller.activeTargetSetWrap.imageNames;
            expect(remaining).toEqual(['only/image.bin']);
        });
    });

    it('adds the selected image through the controller', async () => {
        const main = manageSolutionWebviewMainFactory({ webviewManager });
        await main.activate(context as unknown as vscode.ExtensionContext);
        const rootDir = path.resolve('root');
        main.controller.csolutionYml.fileName = path.join(rootDir, 'solution.csolution.yml');
        const addImageSpy = jest.spyOn(main.controller, 'addImage').mockResolvedValue(
            main.controller.activeTargetSetWrap.addImage('images/application.axf')
        );
        jest.spyOn(vscode.window, 'showOpenDialog').mockResolvedValue([
            URI.file(path.join(rootDir, 'images', 'application.axf')) as unknown as vscode.Uri
        ]);

        await fireAndWait('ADD_NEW_IMAGE');

        expect(addImageSpy).toHaveBeenCalledWith('images/application.axf');
    });

    it('preserves the start processor in published state and undo/redo snapshots on SET_DEBUGGER', async () => {
        const onEdit = jest.fn();
        const main = manageSolutionWebviewMainFactory({
            webviewManager,
            onEdit,
        });
        await main.activate(context as unknown as vscode.ExtensionContext);
        main.controller.csolutionService = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                device: { processors: [{ name: 'CM4', core: 'Cortex-M4' }, { name: 'CM7', core: 'Cortex-M7' }] },
            }),
        });
        main.controller.setActiveTargetSet('STM32H7', 'debug');
        main.controller.activeTargetTypeWrap!.device = 'STMicroelectronics::STM32H747XIHx';
        main.controller.activeTargetSetWrap.ensureDebugger().object = {
            name: 'ST-Link@pyOCD',
            'start-pname': 'CM7',
            clock: 5000000,
        };
        const beforeSnapshot = main.getSolutionSnapshot();

        await main['handleMessage']({ type: 'SET_DEBUGGER', name: 'CMSIS-DAP@pyOCD' });

        const afterSnapshot = main.getSolutionSnapshot();
        expect(main.controller.activeDebugger?.object).toEqual({ name: 'CMSIS-DAP@pyOCD', 'start-pname': 'CM7' });
        expect(afterSnapshot.usedCoreNames).toEqual(['CM4', 'CM7']);
        expect(webviewManager.sendMessage).toHaveBeenCalledWith({ type: 'DEBUGGER', data: 'CMSIS-DAP@pyOCD' });
        expect(webviewManager.sendMessage).toHaveBeenCalledWith({ type: 'DATA_CONTEXT_SELECTION', data: afterSnapshot });
        expect(onEdit).toHaveBeenCalledTimes(1);
        expect(onEdit).toHaveBeenCalledWith('SET_DEBUGGER', beforeSnapshot, afterSnapshot);

        await main.applySnapshot(beforeSnapshot);
        expect(main.controller.activeDebugger?.object).toEqual({
            name: 'ST-Link@pyOCD',
            'start-pname': 'CM7',
            clock: 5000000,
        });
        await main.applySnapshot(afterSnapshot);
        expect(main.getSolutionSnapshot()).toEqual(afterSnapshot);
    });

    it('updates context on SET_SELECTED_CONTEXTS', async () => {
        const initial = solutionDataFactory();
        const updated = solutionDataFactory();
        updated.targets[0].name = 'updatedTarget';

        const main = manageSolutionWebviewMainFactory({
            webviewManager
        });
        await main.activate(context as unknown as vscode.ExtensionContext);
        main.controller.solutionData = initial;

        await fireAndWait('SET_SELECTED_CONTEXTS', { data: updated });

        expect(main.controller.solutionData.targets[0].name).toBe('updatedTarget');
    });

    describe('snapshot and edit recording', () => {
        it('invokes onEdit with before/after snapshots for SET_SELECTED_CONTEXTS', async () => {
            const onEdit = jest.fn();
            const main = manageSolutionWebviewMainFactory({
                webviewManager,
                onEdit
            });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const beforeSnapshot = main.getSolutionSnapshot();
            const updated = solutionDataFactory();
            updated.targets[0].name = 'edited-target';

            await fireAndWait('SET_SELECTED_CONTEXTS', { data: updated });

            expect(onEdit).toHaveBeenCalledTimes(1);
            const [label, before, after] = onEdit.mock.calls[0];
            expect(label).toBe('SET_SELECTED_CONTEXTS');
            expect(before).toEqual(beforeSnapshot);
            expect(after.targets[0].name).toBe('edited-target');
        });

        it('getSolutionSnapshot returns a detached clone', async () => {
            const main = manageSolutionWebviewMainFactory({ webviewManager });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const snapshot = main.getSolutionSnapshot();
            snapshot.targets[0].name = 'mutated-outside';

            expect(main.getSolutionSnapshot().targets[0].name).not.toBe('mutated-outside');
        });

        it('applySnapshot applies snapshots (undo/redo style) and emits dirty state updates', async () => {
            const main = manageSolutionWebviewMainFactory({ webviewManager });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const setSolutionDataSpy = jest.spyOn(main.controller, 'solutionData', 'set');
            jest.spyOn(main as any, 'isDirty', 'get')
                .mockReturnValueOnce(true)
                .mockReturnValueOnce(false);

            const undoSnapshot = solutionDataFactory();
            undoSnapshot.targets[0].name = 'undo-target';
            const redoSnapshot = solutionDataFactory();
            redoSnapshot.targets[0].name = 'redo-target';

            await main.applySnapshot(undoSnapshot);
            await main.applySnapshot(redoSnapshot);

            expect(setSolutionDataSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({
                targets: expect.arrayContaining([expect.objectContaining({ name: 'undo-target' })])
            }));
            expect(setSolutionDataSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({
                targets: expect.arrayContaining([expect.objectContaining({ name: 'redo-target' })])
            }));

            const dirtyMessages = webviewManager.sendMessage.mock.calls
                .map(c => c[0])
                .filter(m => m.type === 'IS_DIRTY')
                .map(m => m.data);
            expect(dirtyMessages).toEqual(expect.arrayContaining([true, false]));
        });
    });

    it('toggles debugger enabled state on TOGGLE_DEBUGGER', async () => {
        const main = manageSolutionWebviewMainFactory({
            webviewManager
        });
        await main.activate(context as unknown as vscode.ExtensionContext);

        await fireAndWait('TOGGLE_DEBUGGER', { value: true });
        await fireAndWait('TOGGLE_DEBUGGER', { value: false });

        const debuggerMessages = webviewManager.sendMessage.mock.calls
            .filter(c => c[0].type === 'DEBUGGER');
        expect(debuggerMessages.length).toBeGreaterThanOrEqual(2);
    });

    it('updates debug adapter section on TOGGLE_DEBUG_ADAPTER_SECTION', async () => {
        const main = manageSolutionWebviewMainFactory({
            webviewManager
        });
        await main.activate(context as unknown as vscode.ExtensionContext);

        await fireAndWait('TOGGLE_DEBUG_ADAPTER_SECTION', { section: 'connection' });

        expect(webviewManager.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'DEBUG_ADAPTERS' })
        );
    });

    it('records trace subsection edits in snapshots and restores them through undo and redo', async () => {
        const onEdit = jest.fn();
        const configurationProvider = configurationProviderFactory({ [manifest.CONFIG_EXPERIMENTAL_FEATURES]: true });
        const main = manageSolutionWebviewMainFactory({ webviewManager, onEdit, configurationProvider });
        await main.activate(context as unknown as vscode.ExtensionContext);
        main.controller.enableDebugger(true, 'Test Adapter');
        main.controller.experimentalFeatures = true;
        const before = main.getSolutionSnapshot();

        await fireAndWait('ADD_DEBUG_ADAPTER_SUBSECTION', { section: 'trace', subsection: ['serialwire'] });
        await fireAndWait('SET_DEBUG_ADAPTER_PROPERTY', { service: 'trace', subsection: ['serialwire'], key: 'input-clock', value: 64000000 });
        await fireAndWait('SET_DEBUG_ADAPTER_SUBSECTION_ENABLED', { section: 'trace', subsection: ['serialwire'], enabled: false });
        const configured = main.getSolutionSnapshot();
        expect(main.controller.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual([
            { 'swo-uart': null, mode: 'off', 'input-clock': 64000000 },
        ]);

        await fireAndWait('REMOVE_DEBUG_ADAPTER_SUBSECTION', { section: 'trace', subsection: ['serialwire'] });
        expect(main.controller.activeDebugger?.item?.getChild('trace')).toBeUndefined();
        expect(onEdit).toHaveBeenCalledTimes(4);
        expect(onEdit.mock.calls.map(([label]) => label)).toEqual([
            'ADD_DEBUG_ADAPTER_SUBSECTION', 'UPDATE_DEBUGGER_PARAMETER', 'SET_DEBUG_ADAPTER_SUBSECTION_ENABLED', 'REMOVE_DEBUG_ADAPTER_SUBSECTION',
        ]);

        await main.applySnapshot(before);
        expect(main.controller.activeDebugger?.item?.getChild('trace')).toBeUndefined();
        await main.applySnapshot(configured);
        expect(main.getSolutionSnapshot()).toEqual(configured);
    });

    it('routes nested field messages by descriptor identity without creating a node for the display identity', async () => {
        const main = manageSolutionWebviewMainFactory({ webviewManager });
        await main.activate(context as unknown as vscode.ExtensionContext);
        main.controller.enableDebugger(true, 'Test Adapter');
        main.controller['debugAdaptersCache'] = [{
            name: 'Test Adapter',
            'user-interface': [{
                id: 'advanced', section: 'Advanced', 'yml-node': 'settings', options: [],
                subsections: [{
                    id: 'transport', section: 'Transport', options: [],
                    subsections: [{
                        id: 'channel', section: 'Channel', options: [{ name: 'Clock', 'yml-node': 'input-clock', type: 'number' }],
                    }],
                }],
            }],
        }];

        await fireAndWait('SET_DEBUG_ADAPTER_PROPERTY', {
            service: 'advanced', subsection: ['transport', 'channel'], key: 'input-clock', value: 64000000,
        });

        expect(main.controller.activeDebugger?.item?.getChild('settings')?.toObject()).toEqual({ transport: { channel: { 'input-clock': 64000000 } } });
        expect(main.controller.activeDebugger?.item?.getChild('advanced')).toBeUndefined();
    });

    describe('onDidChangeLoadState callback', () => {
        it('keeps the old document state while its tab is awaiting close', async () => {
            const oldPath = path.resolve('old.csolution.yml');
            const newPath = path.resolve('new.csolution.yml');
            const solutionManager = solutionManagerFactory();
            solutionManager.getCsolution.mockReturnValue(csolutionFactory({ solutionPath: newPath }));
            const main = manageSolutionWebviewMainFactory({ solutionManager, webviewManager });
            delete (main as any).loadSolution;
            (webviewManager as any).attachPanel = jest.fn();
            webviewManager.isPanelActive = true;
            main.attachToPanel({} as vscode.WebviewPanel, vscode.Uri.file(oldPath));
            const controller = main.controller;
            controller.csolutionYml.fileName = oldPath;
            controller.activeTargetSetWrap.addImage('unsaved.axf');
            const editedSolution = structuredClone(controller.csolutionYml.object);

            await (main as any).handleSolutionLoadChange({
                previousState: { solutionPath: newPath, loaded: false },
                newState: { solutionPath: newPath, loaded: true },
            });
            await main.sendContextData();

            expect(main.controller).toBe(controller);
            expect(controller.csolutionYml.object).toEqual(editedSolution);
            expect(controller.csolutionYml.isModified()).toBe(true);
            expect(webviewManager.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'DATA_CONTEXT_SELECTION' }));
        });

        it('publishes cores after conversion without reloading unsaved edits', async () => {
            const solutionManager = solutionManagerFactory();
            const solutionPath = path.resolve('solution.csolution.yml');
            const globalSolution = csolutionFactory({ solutionPath });
            const getDefaults = jest.spyOn(globalSolution, 'getDefaultTargetConfiguration').mockResolvedValue(undefined);
            solutionManager.getCsolution.mockReturnValue(globalSolution);
            const main = manageSolutionWebviewMainFactory({ solutionManager, webviewManager });
            delete (main as any).loadSolution;
            (main as any).webviewManager.isPanelActive = true;
            const controller = main.controller;
            controller.csolutionYml.fileName = solutionPath;
            controller.csolutionService = csolutionServiceFactory({
                getDeviceInfo: jest.fn().mockResolvedValue({
                    device: { processors: [
                        { name: 'C0', core: 'Cortex-M0' },
                        { name: 'C1', core: 'Cortex-M1' },
                    ] },
                }),
            });
            const loadSolution = jest.spyOn(controller, 'loadSolution').mockResolvedValue(ETextFileResult.Success);

            await main.sendContextData();
            expect(getDefaults).toHaveBeenCalledTimes(1);
            expect(controller.solutionData.usedCoreNames).toEqual([]);
            controller.activeTargetSetWrap.addImage('unsaved.axf');
            const editedSolution = structuredClone(controller.csolutionYml.object);
            expect(controller.csolutionYml.isModified()).toBe(true);
            webviewManager.sendMessage.mockClear();
            getDefaults.mockResolvedValue({
                debugAdapterName: 'CMSIS-DAP',
                device: 'Vendor::Device',
                targetType: controller.activeTargetTypeName,
            });

            await (main as any).handleSolutionLoadChange({
                previousState: { solutionPath, loaded: true, converted: false, activated: false },
                newState: { solutionPath, loaded: true, converted: true, activated: true },
            });

            expect(getDefaults).toHaveBeenCalledTimes(2);
            expect(loadSolution).toHaveBeenCalledTimes(1);
            expect(controller.csolutionService.getDeviceInfo).toHaveBeenCalledWith({ id: 'Vendor::Device' });
            expect(webviewManager.sendMessage).toHaveBeenCalledWith({
                type: 'DATA_CONTEXT_SELECTION',
                data: expect.objectContaining({ usedCoreNames: ['C0', 'C1'] }),
            });
            expect(controller.csolutionYml.object).toEqual(editedSolution);
            expect(controller.csolutionYml.isModified()).toBe(true);
            expect(webviewManager.sendMessage).toHaveBeenCalledWith({ type: 'IS_DIRTY', data: true });
        });

        it('reloads solution before active target validation when external files changed', async () => {
            const solutionManager = solutionManagerFactory();
            const main = manageSolutionWebviewMainFactory({
                solutionManager,
                webviewManager
            });

            (main as any).webviewManager.isPanelActive = true;

            const callOrder: string[] = [];
            const loadSolutionSpy = jest.spyOn(main as any, 'loadSolution').mockImplementation(async () => {
                callOrder.push('loadSolution');
                return ETextFileResult.Success;
            });
            const sendContextDataFromControllerStateSpy = jest.spyOn(main as any, 'sendContextDataFromControllerState').mockResolvedValue(undefined);

            const hasExternalFileChangesSpy = jest.spyOn(main.controller, 'hasExternalFileChanges').mockImplementation(() => {
                callOrder.push('hasExternalFileChanges');
                return true;
            });

            const ensureActiveTargetTypeNameSpy = jest.spyOn(main.controller, 'ensureActiveTargetTypeName').mockImplementation(async () => {
                callOrder.push('ensureActiveTargetTypeName');
                return false;
            });

            await (main as any).handleSolutionLoadChange({
                previousState: { solutionPath: '/path/to/solution.csolution.yml', converted: true, loaded: true },
                newState: { solutionPath: '/path/to/solution.csolution.yml', converted: true, loaded: true }
            });

            expect(hasExternalFileChangesSpy).toHaveBeenCalledTimes(1);
            expect(loadSolutionSpy).toHaveBeenCalledTimes(1);
            expect(ensureActiveTargetTypeNameSpy).toHaveBeenCalledTimes(1);
            expect(callOrder).toEqual([
                'hasExternalFileChanges',
                'loadSolution',
                'ensureActiveTargetTypeName',
            ]);
            expect(sendContextDataFromControllerStateSpy).toHaveBeenCalledTimes(1);
        });

        it('calls sendContextDataFromControllerState when transitioning to active state', async () => {
            const solutionManager = solutionManagerFactory();
            const main = manageSolutionWebviewMainFactory({
                solutionManager,
                webviewManager
            });
            (main as any).webviewManager.isPanelActive = jest.fn().mockReturnValue(true);

            // Spy on broadcast helper to verify it gets called
            const sendContextDataFromControllerStateSpy = jest.spyOn(main as any, 'sendContextDataFromControllerState').mockResolvedValue(undefined);

            await main.activate(context as vscode.ExtensionContext);

            solutionManager.fireOnDidChangeLoadState!(
                { converted: true, loaded: true, solutionPath: '/path/to/solution.csolution.yml' },
                { converted: true, loaded: false, solutionPath: '/path/to/solution.csolution.yml' }
            );

            await waitTimeout();

            expect(sendContextDataFromControllerStateSpy).toHaveBeenCalled();
            expect(webviewManager.sendMessage).toHaveBeenCalledWith({ type: 'IS_BUSY', data: true });
        });

        it('calls sendContextDataFromControllerState when transitioning from idle to active', async () => {
            const solutionManager = solutionManagerFactory();
            const main = manageSolutionWebviewMainFactory({
                solutionManager,
                webviewManager
            });
            (main as any).webviewManager.isPanelActive = jest.fn().mockReturnValue(true);

            const sendContextDataFromControllerStateSpy = jest.spyOn(main as any, 'sendContextDataFromControllerState').mockResolvedValue(undefined);

            await main.activate(context as vscode.ExtensionContext);

            const event: SolutionLoadStateChangeEvent = {
                previousState: { solutionPath: undefined },
                newState: { solutionPath: '/path/to/solution.csolution.yml' }
            };

            solutionManager.onDidChangeLoadStateEmitter!.fire(event);

            await waitTimeout();

            expect(sendContextDataFromControllerStateSpy).toHaveBeenCalled();
        });

        it('does not call sendContextData when transitioning from active to idle', async () => {
            const solutionManager = solutionManagerFactory();
            const main = manageSolutionWebviewMainFactory({
                solutionManager,
                webviewManager
            });

            const sendContextDataSpy = jest.spyOn(main as any, 'sendContextData').mockResolvedValue(undefined);

            await main.activate(context as vscode.ExtensionContext);

            const event: SolutionLoadStateChangeEvent = {
                previousState: { solutionPath: '/path' },
                newState: { solutionPath: undefined }
            };

            solutionManager.onDidChangeLoadStateEmitter!.fire(event);

            expect(sendContextDataSpy).not.toHaveBeenCalled();
        });

        it('clears context and disposes panel when active solution is removed', async () => {
            const solutionManager = solutionManagerFactory();
            const main = manageSolutionWebviewMainFactory({
                solutionManager,
                webviewManager
            });

            (main as any).webviewManager.isPanelActive = true;
            const clearContextSpy = jest.spyOn(main as any, 'clearContext').mockResolvedValue(undefined);
            const sendContextDataSpy = jest.spyOn(main as any, 'sendContextData').mockResolvedValue(undefined);
            const disposeSpy = jest.spyOn((main as any).webviewManager, 'disposePanel');

            await (main as any).handleSolutionLoadChange({
                previousState: { solutionPath: '/path/to/solution.csolution.yml', converted: true, loaded: true },
                newState: { solutionPath: undefined, converted: true, loaded: true }
            });

            expect(clearContextSpy).toHaveBeenCalledTimes(1);
            expect(disposeSpy).toHaveBeenCalledTimes(1);
            expect(sendContextDataSpy).not.toHaveBeenCalled();
        });
    });

    it('subscribes to configuration changes and sends AUTO_UPDATE', async () => {
        const settings = {
            [`${manifest.PACKAGE_NAME}.${manifest.CONFIG_AUTO_DEBUG_LAUNCH}`]: true,
        };
        const configurationProvider = configurationProviderFactory(settings);
        const main = manageSolutionWebviewMainFactory({ webviewManager, configurationProvider });

        await main.activate(context as unknown as vscode.ExtensionContext);
        await configurationProvider.setConfigVariable(manifest.CONFIG_AUTO_DEBUG_LAUNCH, false);

        expect(webviewManager.sendMessage).toHaveBeenCalledWith({ type: 'AUTO_UPDATE', data: false });
    });

    it('does not show warning message on dispose when not dirty', async () => {
        const main = manageSolutionWebviewMainFactory({ webviewManager });
        await main.activate(context as unknown as vscode.ExtensionContext);
        await fireAndWait('GET_CONTEXT_SELECTION_DATA');

        jest.spyOn(main.controller.cmsisJsonFile, 'isModified').mockReturnValue(false);
        jest.spyOn(main.controller.csolutionYml, 'isModified').mockReturnValue(false);
        const warnSpy = jest.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined);

        webviewManager.didDisposeEmitter.fire();
        await waitTimeout();

        expect(warnSpy).not.toHaveBeenCalled();
    });

    describe('openFile handling', () => {
        it.each(['file.txt', 'file.yml', 'file.cproject.yml'])('opens %s via vscode.open on OPEN_FILE', async fileName => {
            const commandsProvider = commandsProviderFactory();
            const main = manageSolutionWebviewMainFactory({
                webviewManager,
                commandsProvider,
            });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const filePath = `tmp/some/${fileName}`;
            await fireAndWait('OPEN_FILE', { path: filePath });

            expectOpenedFilePath(commandsProvider, filePath);
        });

        it.each(['relative', 'absolute'])('opens a solution source in text mode with a resolved %s path', async pathType => {
            const commandsProvider = commandsProviderFactory();
            const main = manageSolutionWebviewMainFactory({ webviewManager, commandsProvider });
            const rootDir = path.resolve('workspace');
            main.controller.csolutionYml.fileName = path.join(rootDir, 'active.csolution.yml');
            const relativePath = path.join('nested', 'linked.csolution.yml');
            const resolvedPath = path.join(rootDir, relativePath);

            await main['handleMessage']({
                type: 'OPEN_FILE',
                path: pathType === 'absolute' ? resolvedPath : relativePath,
            });

            expect(commandsProvider.executeCommand).toHaveBeenCalledTimes(1);
            expect(commandsProvider.executeCommand).toHaveBeenCalledWith(
                `${manifest.PACKAGE_NAME}.openManageSolutionTextEditor`, vscode.Uri.file(resolvedPath),
            );
        });

        it.each(['solution.csolution.yml', 'https://example.com/documentation'])('preserves external opening for %s', async filePath => {
            const commandsProvider = commandsProviderFactory();
            const openFileExternal = { openFile: jest.fn() };
            const main = manageSolutionWebviewMainFactory({ webviewManager, commandsProvider, openFileExternal });

            await main['handleMessage']({ type: 'OPEN_FILE', path: filePath, external: true });

            expect(openFileExternal.openFile).toHaveBeenCalledWith(filePath);
            expect(commandsProvider.executeCommand).not.toHaveBeenCalled();
        });

        it('normalizes already absolute paths on OPEN_FILE', async () => {
            const commandsProvider = commandsProviderFactory();
            const main = manageSolutionWebviewMainFactory({
                webviewManager,
                commandsProvider
            });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const filePath = path.resolve('tmp', 'some', 'absolute-file.txt');
            await fireAndWait('OPEN_FILE', { path: filePath });

            expectOpenedAbsoluteFilePath(commandsProvider, filePath);
        });

        it('treats Windows drive-letter paths as absolute on OPEN_FILE', async () => {
            const commandsProvider = commandsProviderFactory();
            const main = manageSolutionWebviewMainFactory({
                webviewManager,
                commandsProvider
            });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const filePath = path.win32.join('C:\\', 'toolchain', 'bin', 'adapter.exe');
            await fireAndWait('OPEN_FILE', { path: filePath });

            expectOpenedAbsoluteFilePath(commandsProvider, filePath);
        });
    });

    it('calls setActiveTargetSet and sendContextData on SET_SELECTED_TARGET', async () => {
        const main = manageSolutionWebviewMainFactory({ webviewManager });
        await main.activate(context as unknown as vscode.ExtensionContext);

        const controller = main.controller;
        const setActiveSpy = jest.spyOn(controller, 'setActiveTargetSet').mockReturnValue(true as any);
        const sendContextDataSpy = jest.spyOn(main as any, 'sendContextData').mockResolvedValue(undefined);

        await fireAndWait('SET_SELECTED_TARGET', { target: 'myTarget', set: 'mySet' });

        expect(setActiveSpy).toHaveBeenCalledWith('myTarget', 'mySet');
        expect(sendContextDataSpy).toHaveBeenCalled();
    });

    describe('updateDebuggerParameter', () => {
        it.each([
            { deviceCoreNames: ['Cortex-M0p', 'Cortex-M4'], pname: 'Cortex-M0p' },
            { deviceCoreNames: ['Cortex-M0p'], pname: 'Cortex-M0p' },
            { deviceCoreNames: [undefined], pname: undefined },
            { deviceCoreNames: [null], pname: null },
            { deviceCoreNames: [''], pname: '' },
        ])('keeps one STDIO entry when selecting File mode with device cores $deviceCoreNames', async ({ deviceCoreNames, pname }) => {
            const main = manageSolutionWebviewMainFactory({ webviewManager });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const adapter: DebugAdapter = {
                name: 'Test Adapter',
                'user-interface': [{
                    section: 'Standard I/O',
                    'yml-node': 'stdio',
                    select: false,
                    'pname-options': true,
                    options: [{
                        name: 'Redirect Mode',
                        'yml-node': 'mode',
                        type: 'enum',
                        default: 'monitor',
                        values: [{ name: 'Text File', value: 'file' }],
                    }],
                }],
            };
            const adaptersFile = new DebugAdaptersYamlFile();
            jest.spyOn(adaptersFile, 'debugAdapters', 'get').mockReturnValue([adapter]);
            const controller = main.controller;
            controller['debugAdaptersYmlFile'] = adaptersFile;
            controller.enableDebugger(true, adapter.name);
            controller.activeTargetTypeWrap!.device = 'TestVendor::TestDevice';
            controller.activeTargetSetWrap.addImage('Blinky.axf').device = pname ?? undefined;
            controller.csolutionService = csolutionServiceFactory({
                getDeviceInfo: jest.fn().mockResolvedValue({
                    device: {
                        processors: deviceCoreNames.map(name => ({ name, core: 'Cortex-M0+' })),
                    },
                }),
            });

            await fireAndWait('TOGGLE_DEBUG_ADAPTER_SECTION', { section: 'stdio' });
            await fireAndWait('SET_DEBUG_ADAPTER_PROPERTY', {
                service: 'stdio',
                key: 'mode',
                value: 'file',
                pname,
            });

            const expectedEntry = pname ? { pname, mode: 'file' } : { mode: 'file' };
            expect(controller.activeDebugger?.item?.getChild('stdio')?.toObject()).toEqual([expectedEntry]);
        });

        it.each([undefined, null, ''])('assigns the only named processor when reusing a STDIO entry with pname=%s', async legacyPname => {
            const main = manageSolutionWebviewMainFactory({ webviewManager });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const controller = main.controller;
            controller.enableDebugger(true, 'Test Adapter');
            controller.activeTargetTypeWrap!.device = 'TestVendor::TestDevice';
            controller.activeDebugger?.item?.createChild('stdio', true).fromObject([
                { mode: 'monitor', port: 4444, ...(legacyPname === undefined ? {} : { pname: legacyPname }) },
            ]);
            controller.csolutionService = csolutionServiceFactory({
                getDeviceInfo: jest.fn().mockResolvedValue({
                    device: { processors: [{ name: 'Cortex-M0p', core: 'Cortex-M0+' }] },
                }),
            });

            await fireAndWait('SET_DEBUG_ADAPTER_PROPERTY', {
                service: 'stdio',
                key: 'mode',
                value: 'file',
                pname: 'Cortex-M0p',
            });

            expect(controller.activeDebugger?.item?.getChild('stdio')?.toObject()).toEqual([
                { mode: 'file', port: 4444, pname: 'Cortex-M0p' },
            ]);
        });

        it('creates missing sections for field edits without invoking the switch action', async () => {
            const main = manageSolutionWebviewMainFactory({ webviewManager });
            await main.activate(context as unknown as vscode.ExtensionContext);
            main.controller.enableDebugger(true, 'Test Adapter');
            const toggle = jest.spyOn(main.controller, 'toggleDebugAdapterSection');

            await fireAndWait('SET_DEBUG_ADAPTER_PROPERTY', { service: 'settings', key: 'port', value: 3333 });
            expect(main.controller.activeDebugger?.item?.getChild('settings')?.toObject()).toEqual({ port: '3333' });
            expect(toggle).not.toHaveBeenCalled();

            await fireAndWait('SET_DEBUG_ADAPTER_PROPERTY', { service: 'settings', key: 'host', value: 'localhost' });
            expect(main.controller.activeDebugger?.item?.getChild('settings')?.toObject()).toEqual({ port: '3333', host: 'localhost' });
        });

        it('invokes setDebuggerParameter with stringified value and sends DEBUG_ADAPTERS + DATA_CONTEXT_SELECTION', async () => {
            const main = manageSolutionWebviewMainFactory({ webviewManager });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const spy = jest.spyOn(main.controller, 'setDebuggerParameter');

            await fireAndWait('SET_DEBUG_ADAPTER_PROPERTY', {
                service: 'gdb',
                key: 'port',
                value: 3333
            });

            expect(spy).toHaveBeenCalledWith('gdb', 'port', '3333');
            const sentTypes = webviewManager.sendMessage.mock.calls.map(c => c[0].type);
            expect(sentTypes).toContain('DEBUG_ADAPTERS');
            expect(sentTypes).toContain('DATA_CONTEXT_SELECTION');
        });
    });

    it('resets wasDirty after saving changes', async () => {
        const main = manageSolutionWebviewMainFactory({ webviewManager });

        const controller = main.controller;
        const saveSpy = jest.spyOn(controller, 'saveSolution').mockResolvedValue(true);
        const setBusyStateSpy = jest.spyOn(main as any, 'setBusyState').mockResolvedValue(undefined);
        const sendContextDataSpy = jest.spyOn(main as any, 'sendContextData').mockResolvedValue(undefined);
        jest.spyOn(main as any, 'isDirty', 'get').mockReturnValue(true);
        (main as any).wasDirty = true;

        await (main as any).saveChanges();

        expect(setBusyStateSpy).toHaveBeenNthCalledWith(1, true);
        expect(saveSpy).toHaveBeenCalledWith((main as any).solutionManager);
        expect(setBusyStateSpy).toHaveBeenNthCalledWith(2, false);
        expect(sendContextDataSpy).toHaveBeenCalled();
        expect((main as any).wasDirty).toBe(false);
    });

    it('preserves dirty state when saving fails', async () => {
        const main = manageSolutionWebviewMainFactory({ webviewManager });
        jest.spyOn(main.controller, 'saveSolution').mockResolvedValue(false);
        jest.spyOn(main as any, 'isDirty', 'get').mockReturnValue(true);
        const sendContextDataSpy = jest.spyOn(main as any, 'sendContextData');
        (main as any).wasDirty = true;

        await expect(main.saveChanges()).rejects.toThrow('Failed to save Manage Solution changes.');

        expect((main as any).wasDirty).toBe(true);
        expect(sendContextDataSpy).not.toHaveBeenCalled();
    });

    it('returns NotExists when no solution loaded', async () => {
        const solutionManager = solutionManagerFactory();
        jest.spyOn(solutionManager, 'getCsolution').mockReturnValue(undefined);

        const webviewManager = getMockWebViewManager<Messages.OutgoingMessage>();

        const main = manageSolutionWebviewMainFactory({ solutionManager, webviewManager });

        delete (main as any).loadSolution;
        const result = await main['loadSolution']();

        expect(result).toBe(ETextFileResult.NotExists);
    });

    it('recreates controller when loading a different solution path', async () => {
        const solutionManager = solutionManagerFactory();
        const webviewManager = getMockWebViewManager<Messages.OutgoingMessage>();
        const globalSolution = csolutionFactory({ solutionPath: path.join('new', 'solution.csolution.yml') });
        const defaults = { debugAdapterName: 'default-adapter', device: 'Vendor::Device', targetType: 'test-target' };
        globalSolution.getDefaultTargetConfiguration = jest.fn().mockResolvedValue(defaults);
        solutionManager.getCsolution.mockReturnValue(globalSolution);

        const main = manageSolutionWebviewMainFactory({ solutionManager, webviewManager });
        delete (main as any).loadSolution;

        const initialController = main.controller;
        initialController.csolutionYml.fileName = path.join('old', 'solution.csolution.yml');

        const replacementController = new ManageSolutionController();
        jest.spyOn(replacementController as any, 'loadSolution').mockResolvedValue(ETextFileResult.Success);
        const createControllerSpy = jest.spyOn(main as any, 'createController').mockReturnValue(replacementController as any);

        const result = await (main as any).loadSolution();

        expect(createControllerSpy).toHaveBeenCalled();
        expect((main as any)._controller).toBe(replacementController);
        expect(replacementController.loadSolution).toHaveBeenCalledWith(globalSolution.solutionPath, defaults);
        expect(result).toBe(ETextFileResult.Success);
    });

    describe('selectFileDialog', () => {
        it('sends FILE_SELECTED with relative path and respects defaultUri', async () => {
            const main = manageSolutionWebviewMainFactory({ webviewManager });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const rootDir = path.resolve('root');
            const solutionPath = path.join(rootDir, 'solution.csolution.yml');
            main.controller.csolutionYml.fileName = solutionPath;

            const filePath = path.join(rootDir, 'images', 'app.axf');
            const defaultPath = path.join(rootDir, 'images', 'seed.bin');
            const showOpenDialogSpy = jest.spyOn(vscode.window, 'showOpenDialog').mockResolvedValue([
                URI.file(filePath) as unknown as vscode.Uri
            ]);

            await fireAndWait('SELECT_FILE', {
                requestId: 'image-path',
                options: {
                    defaultUri: defaultPath,
                    canSelectMany: false,
                    openLabel: 'Select File',
                    title: 'Select File',
                }
            });

            const dialogOptions = showOpenDialogSpy.mock.calls[0][0];
            expect(dialogOptions?.defaultUri?.toString()).toBe(URI.file(path.resolve(defaultPath)).toString());
            expect(webviewManager.sendMessage).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'FILE_SELECTED',
                    data: ['images/app.axf'],
                    requestId: 'image-path'
                })
            );
        });

        it('sends FILE_SELECTED with empty data when dialog is cancelled', async () => {
            const main = manageSolutionWebviewMainFactory({ webviewManager });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const rootDir = path.resolve('root');
            main.controller.csolutionYml.fileName = path.join(rootDir, 'solution.csolution.yml');

            jest.spyOn(vscode.window, 'showOpenDialog').mockResolvedValue(undefined);

            await fireAndWait('SELECT_FILE', {
                requestId: 'image-path',
                options: {
                    canSelectMany: false,
                    openLabel: 'Select File',
                    title: 'Select File',
                }
            });

            const selectedMessages = webviewManager.sendMessage.mock.calls
                .map(([message]) => message)
                .filter(message => message.type === 'FILE_SELECTED');

            expect(selectedMessages).toEqual([
                expect.objectContaining({
                    type: 'FILE_SELECTED',
                    data: [],
                    requestId: 'image-path'
                })
            ]);
        });

        it('sends all selected files when canSelectMany is true', async () => {
            const main = manageSolutionWebviewMainFactory({ webviewManager });
            await main.activate(context as unknown as vscode.ExtensionContext);

            const rootDir = path.resolve('root');
            main.controller.csolutionYml.fileName = path.join(rootDir, 'solution.csolution.yml');

            const firstFile = path.join(rootDir, 'images', 'app.axf');
            const secondFile = path.join(rootDir, 'images', 'boot.axf');

            jest.spyOn(vscode.window, 'showOpenDialog').mockResolvedValue([
                URI.file(firstFile) as unknown as vscode.Uri,
                URI.file(secondFile) as unknown as vscode.Uri
            ]);

            await fireAndWait('SELECT_FILE', {
                requestId: 'image-path',
                options: {
                    canSelectMany: true,
                    openLabel: 'Select Files',
                    title: 'Select Files',
                }
            });

            expect(webviewManager.sendMessage).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'FILE_SELECTED',
                    data: ['images/app.axf', 'images/boot.axf'],
                    requestId: 'image-path'
                })
            );
        });
    });
});
