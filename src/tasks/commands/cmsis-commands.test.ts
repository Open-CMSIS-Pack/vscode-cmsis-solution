/**
 * Copyright 2025-2026 Arm Limited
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

import { mockWaitUntilFree, mockWaitUntilUsed } from '../../tcp-port-monitor/tcp-port-monitor.mock';

import * as vscode from 'vscode';
import { CmsisCommands } from './cmsis-commands';
import { CsolutionExtensionImpl } from '../../api/csolution-extension';
import { dataManagerFactory } from '../../data-manager/data-manager.factories';
import type { SolutionCreator } from '../../solutions/solution-creator';
import type { BuildTaskProvider } from '../build/build-task-provider';
import { commandsProviderFactory, MockCommandsProvider } from '../../vscode-api/commands-provider.factories';
import { DebugLaunchProvider } from '../../debug/debug-launch-provider';
import { MockSolutionManager, solutionManagerFactory } from '../../solutions/solution-manager.factories';
import { EtaExt } from '../../eta-ext/eta-ext';
import { extensionContextFactory } from '../../vscode-api/extension-context.factories';
import { configurationProviderFactory, MockConfigurationProvider } from '../../vscode-api/configuration-provider.factories';
import { CONFIG_AUTO_CONFIGURE_TELNET_PORT_MONITOR, PACKAGE_NAME } from '../../manifest';
import { CSolution } from '../../solutions/csolution';
import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { SolutionManager } from '../../solutions/solution-manager';
import { CommandsProvider } from '../../vscode-api/commands-provider';
import path from 'path';
import { setupMockWorkspace } from '../../__test__/test-data';
import { IExtensionApiWrapper } from '../../vscode-api/extension-api-wrapper';
import { Port, SerialMonitorApi } from '@microsoft/vscode-serial-monitor-api';
import { extensionApiWrapperFactory, ExtensionApiWrapperMock } from '../../vscode-api/extension-api-wrapper.factories';
import { CbuildRunYamlFile } from '../../solutions/files/cbuild-run-yaml-file';
import { waitForPromises } from '../../__test__/test-waits';
import { PYOCD_TASK_TYPE } from '../../debug/pyocd-task-provider';
import { TextFile } from '@open-cmsis-pack/cmsis-common/text-file';
import { textFileSystemFactory } from '../../__test__/text-file-system';

jest.mock('vscode');
(vscode.tasks.fetchTasks as jest.Mock) = jest.fn();
(vscode.tasks.executeTask as jest.Mock) = jest.fn();
(vscode.tasks.onDidStartTask as jest.Mock) = jest.fn();
(vscode.tasks.onDidEndTask as jest.Mock) = jest.fn();
(vscode.tasks.onDidEndTaskProcess as jest.Mock) = jest.fn();
(vscode.debug.onDidStartDebugSession as jest.Mock) = jest.fn();
(vscode.debug.onDidTerminateDebugSession as jest.Mock) = jest.fn();
(vscode.debug.onDidReceiveDebugSessionCustomEvent as jest.Mock) = jest.fn();
(vscode.window.showErrorMessage as jest.Mock) = jest.fn();
(vscode.debug.startDebugging as jest.Mock) = jest.fn();
(vscode.workspace.getWorkspaceFolder as jest.Mock) = jest.fn();
(vscode.workspace.onDidChangeConfiguration as jest.Mock) = jest.fn();
(vscode.commands.executeCommand as jest.Mock) = jest.fn();

class DebugLaunchProviderTest extends DebugLaunchProvider {
    private _mockConfig: string | undefined;

    constructor(
        readonly commandsProviderMock = commandsProviderFactory(),
        readonly solutionManagerMock = solutionManagerFactory(),
        readonly configurationProviderMock = configurationProviderFactory(),
        readonly etaMock = jest.mocked(new EtaExt()),
    ) {
        super(
            commandsProviderMock,
            solutionManagerMock,
            configurationProviderMock,
            etaMock,
        );

        etaMock.renderObject = jest.fn().mockImplementation((obj, _) => obj);
    }

    get activeLaunchConfiguration() {
        return this._mockConfig;
    }

    set activeLaunchConfiguration(config: string | undefined) {
        this._mockConfig = config;
    }
}

describe('CmsisCommands', () => {
    let configProvider: MockConfigurationProvider;
    let commandsProvider: MockCommandsProvider;
    let solutionManager: MockSolutionManager;
    let cmsisCommands: CmsisCommands;
    let debugLaunchProvider: DebugLaunchProviderTest;
    let serialMonitorExtension: ExtensionApiWrapperMock<SerialMonitorApi>;
    let onDidChangeConfigurationHandler: (e: vscode.ConfigurationChangeEvent) => Promise<void>;
    let onDidEndTaskProcessHandler: (event: vscode.TaskProcessEndEvent) => Promise<void>;
    let onDidStartDebugSessionHandler: (session: vscode.DebugSession) => Promise<void>;
    let onDidTerminateDebugSessionHandler: (session: vscode.DebugSession) => Promise<void>;
    let onDidReceiveCustomEventHandler: (event: vscode.DebugSessionCustomEvent) => Promise<void>;

    beforeEach(() => {
        jest.clearAllMocks();

        (vscode.workspace.onDidChangeConfiguration as jest.Mock).mockImplementation((handler) => {
            onDidChangeConfigurationHandler = handler;
            return { dispose: jest.fn() };
        });

        (vscode.tasks.onDidEndTaskProcess as jest.Mock).mockImplementation((handler) => {
            onDidEndTaskProcessHandler = handler;
            return { dispose: jest.fn() };
        });

        (vscode.debug.onDidStartDebugSession as jest.Mock).mockImplementation((handler) => {
            onDidStartDebugSessionHandler = handler;
            return { dispose: jest.fn() };
        });

        (vscode.debug.onDidTerminateDebugSession as jest.Mock).mockImplementation((handler) => {
            onDidTerminateDebugSessionHandler = handler;
            return { dispose: jest.fn() };
        });

        (vscode.debug.onDidReceiveDebugSessionCustomEvent as jest.Mock).mockImplementation((handler) => {
            onDidReceiveCustomEventHandler = handler;
            return { dispose: jest.fn() };
        });

        (vscode.tasks.fetchTasks as jest.Mock).mockResolvedValue([]);

        const mockWorkspaceConfig: vscode.WorkspaceConfiguration = {
            get: <T>(key: string): T | undefined => {
                if (key === 'configurations') {
                    return [{ name: 'STLink@pyOCD (launch)' }, { name: 'attach' }] as T;
                }
                if (key === 'compounds') {
                    return [{ name: 'launch' }] as T;
                }
                return undefined;
            },
            has: () => false,
            inspect: () => undefined,
            update: async () => { }
        };

        jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation((section) => {
            if (section === 'launch') {
                return mockWorkspaceConfig;
            }
            return {
                get: () => undefined,
                has: () => false,
                inspect: () => undefined,
                update: async () => { }
            };
        });

        configProvider = configurationProviderFactory({});
        commandsProvider = commandsProviderFactory();
        solutionManager = solutionManagerFactory();
        debugLaunchProvider = new DebugLaunchProviderTest();
        debugLaunchProvider.activeLaunchConfiguration = 'STLink@pyOCD (launch)';

        const portMock = {
            stopMonitoring: jest.fn().mockResolvedValue(undefined),
            onClosed: jest.fn(),
        } as Port;
        const serialMonitorApi = {
            listAvailablePorts: jest.fn().mockResolvedValue([]),
            startMonitoringPort: jest.fn().mockResolvedValue(portMock),
            stopMonitoringPort: jest.fn().mockResolvedValue(false),
            startMonitoringTCPConnection: jest.fn().mockResolvedValue(portMock),
            stopMonitoringTCPConnection: jest.fn().mockResolvedValue(false),
            clearOutput: jest.fn().mockResolvedValue(undefined),
            dispose: jest.fn(),
        } as jest.Mocked<SerialMonitorApi>;
        serialMonitorExtension = extensionApiWrapperFactory<SerialMonitorApi>(serialMonitorApi);
        cmsisCommands = new CmsisCommands(configProvider, commandsProvider, solutionManager, debugLaunchProvider, serialMonitorExtension);
    });

    it('registers the command on activation', async () => {

        jest.spyOn(vscode.tasks, 'fetchTasks').mockResolvedValue([]);

        const debugLaunchProvider = new DebugLaunchProviderTest();
        const cmsisCommands = new CmsisCommands(
            configProvider,
            commandsProvider,
            solutionManager,
            debugLaunchProvider,
            serialMonitorExtension,
        );

        await cmsisCommands.activate(extensionContextFactory());

        expect(commandsProvider.registerCommand).toHaveBeenCalledTimes(11);

        const calls = (commandsProvider.registerCommand as jest.Mock).mock.calls;
        const registeredCommands = calls.map(([command, callback]) => [command, typeof callback]);

        expect(registeredCommands).toEqual([
            [CmsisCommands.loadAndRunCommandId, 'function'],
            [CmsisCommands.stopRunCommandId, 'function'],
            [CmsisCommands.loadAndDebugCommandId, 'function'],
            [CmsisCommands.attachDebuggerCommandId, 'function'],
            [CmsisCommands.detachDebugger, 'function'],
            [CmsisCommands.eraseCommandId, 'function'],
            [CmsisCommands.loadCommandId, 'function'],
            [CmsisCommands.runCommandId, 'function'],
            [CmsisCommands.disabledLoadAndRun, 'function'],
            [CmsisCommands.disabledLoadAndDebug, 'function'],
            [CmsisCommands.targetInfo, 'function']
        ]);
    });

    it('runs a CMSIS task if it exists', async () => {
        const mockTask = { name: 'CMSIS Load+Run', source: 'Workspace', scope: { uri: solutionManager.workspaceFolder } } as unknown as vscode.Task;
        (vscode.tasks.fetchTasks as jest.Mock).mockResolvedValue([mockTask]);

        await cmsisCommands['runCmsisTask']('CMSIS Load+Run', 'running');

        expect(vscode.tasks.executeTask).toHaveBeenCalledWith(mockTask);
    });

    it('preserves Load+Run state transitions for managed tasks without OS process events', async () => {
        const end = new vscode.EventEmitter<{ task: vscode.Task; exitCode: number }>();
        const commands = new CmsisCommands(configProvider, commandsProvider, solutionManager,
            debugLaunchProvider, serialMonitorExtension, { onDidEndTask: end.event, stopTask: jest.fn() });
        jest.mocked(vscode.tasks.fetchTasks).mockResolvedValue([]);
        const context = extensionContextFactory();
        await commands.activate(context);
        const start = jest.mocked(vscode.tasks.onDidStartTask).mock.calls.slice(-1)[0][0];
        const finish = jest.mocked(vscode.tasks.onDidEndTask).mock.calls.slice(-1)[0][0];
        const load = new vscode.Task({ type: PYOCD_TASK_TYPE, args: ['load'] }, vscode.TaskScope.Workspace, 'CMSIS Load', 'Workspace');
        const run = new vscode.Task({ type: PYOCD_TASK_TYPE, args: ['gdbserver'] }, vscode.TaskScope.Workspace, 'CMSIS Run', 'Workspace');
        const event = (task: vscode.Task): vscode.TaskStartEvent => ({ execution: { task, terminate: jest.fn() } });
        start(event(load));
        expect(vscode.commands.executeCommand).toHaveBeenLastCalledWith('setContext', 'canStartDebug', false);
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('setContext', `${PACKAGE_NAME}.executionState`, 'loading');
        end.fire({ task: load, exitCode: 0 });
        finish(event(load));
        expect(commands['taskLifecycles'].get('CMSIS Load')?.exitCode).toBe(0);
        start(event(run));
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('setContext', `${PACKAGE_NAME}.executionState`, 'running');
        end.fire({ task: run, exitCode: 130 });
        finish(event(run));
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('setContext', `${PACKAGE_NAME}.executionState`, 'idle');
        start(event(load));
        end.fire({ task: load, exitCode: 1 });
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('CMSIS Load task failed before launch.');
        finish(event(load));
        end.dispose();
        context.subscriptions.forEach(disposable => disposable?.dispose());
    });

    it('shows error message if CMSIS task is not found', async () => {
        (vscode.tasks.fetchTasks as jest.Mock).mockResolvedValue([]);

        await cmsisCommands['runCmsisTask']('CMSIS x', 'running');

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("Task 'CMSIS x' not found");
    });

    it.each(['CMSIS Load', 'CMSIS Run'])('keeps %s and its compound task connected during graceful Stop', async name => {
        const end = new vscode.EventEmitter<{ task: vscode.Task; exitCode: number }>();
        const stopTask = jest.fn().mockReturnValue(true);
        const commands = new CmsisCommands(configProvider, commandsProvider, solutionManager,
            debugLaunchProvider, serialMonitorExtension, { onDidEndTask: end.event, stopTask });
        const executions = [name, 'CMSIS Load+Run'].map(taskName => ({
            task: new vscode.Task({ type: taskName === name ? PYOCD_TASK_TYPE : 'shell' }, vscode.TaskScope.Workspace, taskName, 'Workspace'),
            terminate: jest.fn(),
        }));
        const original = Object.getOwnPropertyDescriptor(vscode.tasks, 'taskExecutions');
        Object.defineProperty(vscode.tasks, 'taskExecutions', { configurable: true, value: executions });
        try {
            await commands['stopCmsisTask']('CMSIS');
            expect(stopTask.mock.calls).toEqual(executions.map(execution => [execution.task]));
            executions.forEach(execution => expect(execution.terminate).not.toHaveBeenCalled());
            stopTask.mockReturnValue(false);
            await commands['stopCmsisTask']('CMSIS');
            executions.forEach(execution => expect(execution.terminate).toHaveBeenCalledTimes(1));
        } finally {
            if (original) {
                Object.defineProperty(vscode.tasks, 'taskExecutions', original);
            } else {
                Reflect.deleteProperty(vscode.tasks, 'taskExecutions');
            }
            end.dispose();
        }
    });

    it('starts debugging if launch config and workspace folder are available', async () => {
        const mockConfig = 'STLink@pyOCD (launch)';
        debugLaunchProvider.activeLaunchConfiguration = mockConfig;
        const mockFolder = { uri: solutionManager.workspaceFolder } as vscode.WorkspaceFolder;

        (vscode.workspace.getWorkspaceFolder as jest.Mock).mockReturnValue(mockFolder);
        (vscode.debug.startDebugging as jest.Mock).mockResolvedValue(true);

        await expect(cmsisCommands.loadAndDebug()).resolves.toBe(true);

        expect(vscode.debug.startDebugging).toHaveBeenCalledWith(mockFolder, mockConfig);
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('workbench.debug.action.focusRepl');
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('workbench.view.debug');
    });

    describe.each(['loadAndDebug', 'attachDebugger'] as const)('API V3 %s', action => {
        const originalExecutions = Object.getOwnPropertyDescriptor(vscode.tasks, 'taskExecutions');

        beforeAll(() => Object.defineProperty(vscode.tasks, 'taskExecutions', { configurable: true, value: [] }));
        afterAll(() => {
            if (originalExecutions) {
                Object.defineProperty(vscode.tasks, 'taskExecutions', originalExecutions);
            } else {
                Reflect.deleteProperty(vscode.tasks, 'taskExecutions');
            }
        });

        function getApi() {
            return new CsolutionExtensionImpl({} as SolutionCreator, {} as BuildTaskProvider,
                dataManagerFactory(), solutionManager, { getPacksInfo: jest.fn() },
                { getToolsEnvironment: jest.fn(), getToolchains: jest.fn() }, commandsProvider,
                { convertSolution: jest.fn() },
                { getClangdContext: jest.fn(), setClangdContext: jest.fn() },
                cmsisCommands, { getPyocdTaskResult: jest.fn() }).getApi(3);
        }

        const configName = action === 'loadAndDebug' ? 'launch' : 'attach';
        const configProperty = action === 'loadAndDebug' ? 'activeLaunchConfiguration' : 'activeAttachConfiguration';
        const folder = { uri: vscode.Uri.file('/workspace/folder'), name: 'folder', index: 0 };

        it.each([true, false])('waits for preparation and forwards startup result %s', async decision => {
            let finishPreparation!: () => void;
            let finishStartup!: (result: boolean) => void;
            jest.spyOn(debugLaunchProvider, 'waitForConfiguration').mockReturnValueOnce(
                new Promise(resolve => { finishPreparation = resolve; }));
            (vscode.workspace.getWorkspaceFolder as jest.Mock).mockReturnValue(folder);
            (vscode.debug.startDebugging as jest.Mock).mockReturnValueOnce(
                new Promise(resolve => { finishStartup = resolve; }));

            const settled = jest.fn();
            const result = getApi()[action]();
            void result.then(settled);
            await waitForPromises();
            expect(settled).not.toHaveBeenCalled();
            expect(vscode.debug.startDebugging).not.toHaveBeenCalled();

            jest.spyOn(debugLaunchProvider, configProperty, 'get').mockReturnValue(configName);
            finishPreparation();
            await waitForPromises();
            expect(vscode.debug.startDebugging).toHaveBeenCalledWith(folder, configName);
            expect(settled).not.toHaveBeenCalled();
            finishStartup(decision);
            await expect(result).resolves.toBe(decision);
        });

        it.each(['configuration', 'workspace entry', 'folder', 'unresolved folder'])('skips startup without a %s', async missing => {
            const cachedName = missing === 'workspace entry' ? 'removed configuration' : configName;
            jest.spyOn(debugLaunchProvider, configProperty, 'get').mockReturnValue(missing === 'configuration' ? undefined : cachedName);
            if (missing === 'folder') {
                Object.defineProperty(solutionManager, 'workspaceFolder', { value: undefined });
            }
            (vscode.workspace.getWorkspaceFolder as jest.Mock).mockReturnValue(missing === 'unresolved folder' ? undefined : folder);
            await expect(getApi()[action]()).resolves.toBe(false);
            expect(vscode.debug.startDebugging).not.toHaveBeenCalled();
        });

        it('recognizes a pending startup after configuration refresh clears the selection', async () => {
            const selection = jest.spyOn(debugLaunchProvider, configProperty, 'get').mockReturnValue(configName);
            (vscode.workspace.getWorkspaceFolder as jest.Mock).mockReturnValue(folder);
            await cmsisCommands.activate(extensionContextFactory());
            const session = { id: 'pending', name: configName, workspaceFolder: folder } as vscode.DebugSession;
            jest.mocked(vscode.debug.startDebugging).mockImplementationOnce(async () => {
                selection.mockReturnValue(undefined);
                onDidStartDebugSessionHandler(session);
                return true;
            });
            await expect(getApi()[action]()).resolves.toBe(true);
            onDidTerminateDebugSessionHandler(session);
            expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(`Debug session ended: ${configName}`);
        });

        it('keeps the registered command result undefined', async () => {
            const start = jest.spyOn(cmsisCommands, action).mockResolvedValue(true);
            const commandId = action === 'loadAndDebug' ? CmsisCommands.loadAndDebugCommandId : CmsisCommands.attachDebuggerCommandId;
            const context = extensionContextFactory();
            await cmsisCommands.activate(context);
            const registration = commandsProvider.registerCommand.mock.calls.find(([id]) => id === commandId);
            expect(registration![1]()).toBeUndefined();
            expect(start).toHaveBeenCalledTimes(1);
            context.subscriptions.forEach(disposable => disposable?.dispose());
        });
    });

    it('shows error message if no debug configuration is available', async () => {
        debugLaunchProvider.activeLaunchConfiguration = undefined;

        await expect(cmsisCommands.loadAndDebug()).resolves.toBe(false);

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining('Unable to start debugging')
        );
    });

    it('returns only tasks scoped to the current workspace folder', async () => {
        const mockUri = solutionManager.workspaceFolder;
        const goodTask = {
            name: 'CMSIS Load',
            source: 'Workspace',
            scope: { uri: mockUri }
        } as unknown as vscode.Task;

        const badTask = {
            name: 'Other',
            source: 'Workspace',
            scope: { uri: vscode.Uri.file('/other/folder') }
        } as unknown as vscode.Task;

        (vscode.tasks.fetchTasks as jest.Mock).mockResolvedValue([goodTask, badTask]);

        const tasks = await cmsisCommands['getTasksFromWorkspace']();

        expect(tasks).toEqual([goodTask]);
    });

    // sets VS Code context for execution states:
    const expectedStates = [
        'unconfigured',
        'idle',
        'loading',
        'running',
        'debugging',
        'erasing'
    ] as const;

    expectedStates.forEach((state) => {
        it(`sets VS Code context for execution state: ${state}`, () => {
            cmsisCommands['setExecutionState'](state);
            expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
                'setContext',
                `${PACKAGE_NAME}.executionState`,
                state
            );
        });
    });

    it('sets execution state to idle if solution is configured', async () => {
        const mockCsolution = {
            cbuildYmlRoot: new Map([['fake.yml', {} as CTreeItem]])
        };

        solutionManager.getCsolution.mockReturnValue(mockCsolution as unknown as CSolution);

        await cmsisCommands.activate(extensionContextFactory());

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'setContext',
            expect.stringContaining('executionState'),
            'idle'
        );
    });


    it('sets execution state to unconfigured if solution is missing', async () => {
        solutionManager.getCsolution.mockReturnValue(undefined);

        await cmsisCommands.activate(extensionContextFactory());

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'setContext',
            expect.stringContaining('executionState'),
            'unconfigured'
        );
    });

    it('registers task end listener into context subscriptions', async () => {
        const context = extensionContextFactory();

        await cmsisCommands.activate(context);

        expect(context.subscriptions.length).toBeGreaterThan(0);
    });

    it('sets state on launch config change', async () => {
        await cmsisCommands.activate(extensionContextFactory());

        expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(12);

        await onDidChangeConfigurationHandler({
            affectsConfiguration: (section) => section === 'launch'
        } as vscode.ConfigurationChangeEvent);

        expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(18);
    });

    it('sets state to idle and shows error if CMSIS Load fails', async () => {
        solutionManager.getCsolution.mockReturnValue({
            cbuildYml: new Map([['mock', {} as unknown]])
        } as unknown as CSolution);

        await cmsisCommands.activate(extensionContextFactory());

        onDidEndTaskProcessHandler({
            execution: { task: { name: 'CMSIS Load' } },
            exitCode: 1
        } as vscode.TaskProcessEndEvent);

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            'CMSIS Load task failed before launch.'
        );
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'setContext',
            expect.stringContaining('executionState'),
            'idle'
        );
    });

    it('sets isDebugging to true and shows message on launch start', async () => {
        await cmsisCommands.activate(extensionContextFactory());

        onDidStartDebugSessionHandler({
            name: debugLaunchProvider.activeLaunchConfiguration, workspaceFolder: { uri: solutionManager.workspaceFolder }
        } as vscode.DebugSession);

        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
            'Debug session started: Launch mode'
        );
    });

    it('sets isDebugging to true and shows message on attach start', async () => {
        const mockConfig = 'STLink@pyOCD (attach)';
        jest.spyOn(debugLaunchProvider, 'activeAttachConfiguration', 'get').mockReturnValue(mockConfig);

        await cmsisCommands.activate(extensionContextFactory());

        onDidStartDebugSessionHandler({
            name: mockConfig, workspaceFolder: { uri: solutionManager.workspaceFolder }
        } as vscode.DebugSession);

        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
            'Debug session started: Attach mode'
        );
    });

    it.each([
        ['launch', CmsisCommands.stopRunCommandId, 'idle'],
        ['attach', CmsisCommands.stopRunCommandId, 'idle'],
        ['attach', CmsisCommands.detachDebugger, 'running'],
    ] as const)('tracks only selected %s members through %s and restores %s', async (mode, commandId, finalState) => {
        const home = { name: 'home', uri: solutionManager.workspaceFolder } as vscode.WorkspaceFolder;
        const other = { name: 'other', uri: vscode.Uri.file('/other') } as vscode.WorkspaceFolder;
        const third = { name: 'third', uri: vscode.Uri.file('/third') } as vscode.WorkspaceFolder;
        const folderDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
        Object.defineProperty(vscode.workspace, 'workspaceFolders', { configurable: true, value: [home, other, third] });
        const compound = { name: 'Both', configurations: ['Core A', 'Unique', 'Ambiguous', { folder: other.name, name: 'Core B' }] };
        jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation((_, scope) => ({
            get: (key: string) => key === 'compounds' ? [compound] :
                (scope === home.uri ? ['Core A'] : scope === other.uri ? ['Core A', 'Unique', 'Ambiguous'] : ['Ambiguous']).map(name => ({ name })),
        }) as unknown as vscode.WorkspaceConfiguration);
        const property = mode === 'launch' ? 'activeLaunchConfiguration' : 'activeAttachConfiguration';
        jest.spyOn(debugLaunchProvider, property, 'get').mockReturnValue(compound.name);
        const lifecycle = cmsisCommands as unknown as {
            startSerialMonitors(): void; stopSerialMonitors(): void; setExecutionState(state: string): void;
        };
        const startMonitors = jest.spyOn(lifecycle, 'startSerialMonitors');
        const stopMonitors = jest.spyOn(lifecycle, 'stopSerialMonitors');
        const state = jest.spyOn(lifecycle, 'setExecutionState');
        const stop = jest.fn(async (_session?: vscode.DebugSession) => undefined);
        vscode.debug.stopDebugging = stop;
        await cmsisCommands.activate(extensionContextFactory());
        state.mockClear();
        const first = { id: 'first', name: 'Core A', workspaceFolder: home } as vscode.DebugSession;
        const second = { id: 'second', name: 'Core B', workspaceFolder: other } as vscode.DebugSession;
        const unrelated = { ...second, id: 'unrelated', workspaceFolder: home };
        onDidStartDebugSessionHandler(unrelated);
        onDidStartDebugSessionHandler({ ...second, name: 'Core A' });
        onDidStartDebugSessionHandler({ ...second, name: 'Ambiguous' });
        expect(startMonitors).not.toHaveBeenCalled();
        const unique = { ...second, id: 'unique', name: 'Unique' };
        onDidStartDebugSessionHandler(first);
        onDidStartDebugSessionHandler(second);
        onDidStartDebugSessionHandler(unique);
        expect(startMonitors).toHaveBeenCalledTimes(1);
        const registration = commandsProvider.registerCommand.mock.calls.find(([id]) => id === commandId);
        const descriptor = Object.getOwnPropertyDescriptor(vscode.tasks, 'taskExecutions');
        Object.defineProperty(vscode.tasks, 'taskExecutions', { configurable: true, value: [] });
        try {
            registration![1]();
            await waitForPromises();
        } finally {
            if (descriptor) {
                Object.defineProperty(vscode.tasks, 'taskExecutions', descriptor);
            } else {
                Reflect.deleteProperty(vscode.tasks, 'taskExecutions');
            }
        }
        expect(stop.mock.calls.map(([session]) => session?.id)).toEqual([first.id, second.id, unique.id]);
        onDidTerminateDebugSessionHandler(unique);
        onDidTerminateDebugSessionHandler(unrelated);
        onDidTerminateDebugSessionHandler(first);
        expect(stopMonitors).not.toHaveBeenCalled();
        expect(state).not.toHaveBeenCalled();
        onDidTerminateDebugSessionHandler(second);
        expect(stopMonitors).toHaveBeenCalledTimes(1);
        expect(state.mock.calls).toEqual([[finalState]]);
        if (folderDescriptor) {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', folderDescriptor);
        } else {
            Reflect.deleteProperty(vscode.workspace, 'workspaceFolders');
        }
    });

    it('handles session termination even after a configuration refresh clears the name', async () => {
        const mockConfig = 'STLink@pyOCD (launch)';
        debugLaunchProvider.activeLaunchConfiguration = mockConfig;

        await cmsisCommands.activate(extensionContextFactory());

        const session = { id: 'launch-session', name: mockConfig, workspaceFolder: { uri: solutionManager.workspaceFolder } } as vscode.DebugSession;
        onDidStartDebugSessionHandler(session);
        debugLaunchProvider.activeLaunchConfiguration = undefined;
        onDidTerminateDebugSessionHandler(session);

        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
            'Debug session ended: STLink@pyOCD (launch)'
        );
    });

    it('shows error and resets state if debugger output contains "Error"', async () => {
        await cmsisCommands.activate(extensionContextFactory());

        onDidReceiveCustomEventHandler({
            event: 'output',
            body: { output: 'Error: Something failed' }
        } as vscode.DebugSessionCustomEvent);

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            'Debugger error output:',
            'Error: Something failed'
        );
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'setContext',
            expect.stringContaining('executionState'),
            'idle'
        );
    });

    it('runs the "CMSIS TargetInfo" task if it exists', async () => {
        solutionManager.getCsolution.mockReturnValue({
            cbuildYmlRoot: new Map([['fake.yml', {} as CTreeItem]])
        } as unknown as CSolution);

        Object.defineProperty(solutionManager, 'loadState', {
            value: { type: 'active', solutionPath: '/fake/solution.csolution.yml' },
            writable: true
        });

        const mockTask = {
            name: 'CMSIS TargetInfo',
            source: 'Workspace',
            scope: { uri: solutionManager.workspaceFolder }
        } as unknown as vscode.Task;

        (vscode.tasks.fetchTasks as jest.Mock).mockResolvedValue([mockTask]);

        await cmsisCommands['runCmsisTask']('CMSIS TargetInfo');

        expect(vscode.tasks.executeTask).toHaveBeenCalledWith(mockTask);
    });

    it('executes a fallback task if targetInfo task is not found', async () => {
        solutionManager.getCsolution.mockReturnValue({
            cbuildYmlRoot: new Map([['fake.yml', {} as CTreeItem]])
        } as unknown as CSolution);

        (vscode.tasks.fetchTasks as jest.Mock).mockResolvedValue([]);

        const shellExecMock = jest.spyOn(vscode, 'ShellExecution');

        await cmsisCommands['runCmsisTask']('CMSIS TargetInfo');

        expect(vscode.tasks.executeTask).toHaveBeenCalledTimes(1);

        const executedTask = (vscode.tasks.executeTask as jest.Mock).mock.calls[0][0];

        expect(executedTask.name).toBe('Target Information');
        expect(executedTask.source).toBe('CMSIS');

        // assert ShellExecution was constructed correctly
        expect(shellExecMock).toHaveBeenCalledWith('pyocd list');
    });

    it('executes Target Information fallback task without active solution', async () => {
        const noSolutionManager = solutionManagerFactory({ workspaceFolder: undefined });
        noSolutionManager.getCsolution.mockReturnValue(undefined);

        const testCommands = new CmsisCommands(
            configProvider,
            commandsProvider,
            noSolutionManager,
            debugLaunchProvider,
            serialMonitorExtension
        );

        (vscode.tasks.fetchTasks as jest.Mock).mockResolvedValue([]);

        const shellExecMock = jest.spyOn(vscode, 'ShellExecution');

        await testCommands['runCmsisTask']('CMSIS TargetInfo');

        expect(vscode.tasks.executeTask).toHaveBeenCalledTimes(1);

        const executedTask = (vscode.tasks.executeTask as jest.Mock).mock.calls[0][0];

        // Should still create a valid task with fallback scope
        expect(executedTask.name).toBe('Target Information');
        expect(executedTask.source).toBe('CMSIS');
        expect(shellExecMock).toHaveBeenCalledWith('pyocd list');
    });

    it('sets execution state to idle after single "CMSIS Load" task completes successfully', async () => {
        solutionManager.getCsolution.mockReturnValue({
            cbuildYmlRoot: new Map([['fake.yml', {} as CTreeItem]])
        } as unknown as CSolution);

        await cmsisCommands.activate(extensionContextFactory());

        onDidEndTaskProcessHandler({
            execution: { task: { name: 'CMSIS Load' } },
            exitCode: 0
        } as vscode.TaskProcessEndEvent);

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'setContext',
            expect.stringContaining('executionState'),
            'idle'
        );
    });

    function createMonitorConfiguration(key: string, port: number): CbuildRunYamlFile {
        const fileName = '/test.cbuild-run.yml';
        TextFile.setFileSystem(textFileSystemFactory(new Map([[fileName, `cbuild-run:
  output: []
  debugger:
    name: CMSIS-DAP
    ${key}:
      - mode: monitor
        port: ${port}
      - mode: off
      - mode: console
      - mode: file
      - mode: monitor
`]])));
        return new CbuildRunYamlFile(fileName);
    }

    afterEach(() => TextFile.setFileSystem());

    it.each(['stdio', 'telnet'])('Starts and stops serial monitors on debug session start and end with %s YAML', async key => {
        await cmsisCommands.activate(extensionContextFactory());

        await configProvider.setConfigVariable(CONFIG_AUTO_CONFIGURE_TELNET_PORT_MONITOR, true);

        const portNumber = 4444;
        const cbuildRunYml = createMonitorConfiguration(key, portNumber);

        const csolution = {
            cbuildRunYml,
        } as unknown as jest.Mocked<CSolution>;
        solutionManager.getCsolution.mockReturnValue(csolution);

        const port = {
            stopMonitoring: jest.fn().mockResolvedValue(undefined),
            onClosed: jest.fn(),
        } as Port;
        serialMonitorExtension.api?.startMonitoringTCPConnection.mockResolvedValueOnce(port);

        // When the debug session starts ...
        onDidStartDebugSessionHandler({
            name: debugLaunchProvider.activeLaunchConfiguration, workspaceFolder: { uri: solutionManager.workspaceFolder }
        } as vscode.DebugSession);

        // ... and the TCP port becomes used
        await mockWaitUntilUsed.resolve();

        // Then the serial monitor should be started
        expect(mockWaitUntilUsed.mock).toHaveBeenCalledTimes(1);
        expect(serialMonitorExtension.api?.startMonitoringTCPConnection).toHaveBeenCalledTimes(1);
        expect(serialMonitorExtension.api?.startMonitoringTCPConnection)
            .toHaveBeenCalledWith(expect.objectContaining({
                host: 'localhost',
                port: portNumber,
            }));

        // When the debug session ends ...
        onDidTerminateDebugSessionHandler({
            name: debugLaunchProvider.activeLaunchConfiguration
        } as vscode.DebugSession);

        // ... and the TCP port becomes free
        await mockWaitUntilFree.resolve();

        // Then the serial monitor should be stopped
        expect(port.stopMonitoring).toHaveBeenCalledTimes(1);
    });

    it.each(['stdio', 'telnet'])('Skip serial port monitoring when ports do not become used with %s YAML', async key => {
        await cmsisCommands.activate(extensionContextFactory());

        await configProvider.setConfigVariable(CONFIG_AUTO_CONFIGURE_TELNET_PORT_MONITOR, true);

        const cbuildRunYml = createMonitorConfiguration(key, 4444);

        const csolution = {
            cbuildRunYml,
        } as unknown as jest.Mocked<CSolution>;
        solutionManager.getCsolution.mockReturnValue(csolution);

        const port = {
            stopMonitoring: jest.fn().mockResolvedValue(undefined),
            onClosed: jest.fn(),
        } as Port;
        serialMonitorExtension.api?.startMonitoringTCPConnection.mockResolvedValueOnce(port);

        // When the debug session starts ...
        onDidStartDebugSessionHandler({
            name: debugLaunchProvider.activeLaunchConfiguration, workspaceFolder: { uri: solutionManager.workspaceFolder }
        } as vscode.DebugSession);

        // ... and the TCP port does not become used
        await waitForPromises();

        // Then the serial monitor should be started
        expect(serialMonitorExtension.api?.startMonitoringTCPConnection).not.toHaveBeenCalled();

        // When the debug session ends ...
        onDidTerminateDebugSessionHandler({
            name: debugLaunchProvider.activeLaunchConfiguration
        } as vscode.DebugSession);

        // ... and the TCP port still is not used
        await waitForPromises();

        // Then there is no port to stop monitoring
        expect(port.stopMonitoring).not.toHaveBeenCalled();
    });

});

describe('updateTaskAndLaunchContexts', () => {
    let configProvider: MockConfigurationProvider;
    let solutionManager: SolutionManager;
    let debugLaunchProvider: DebugLaunchProvider;
    let commandsProvider: CommandsProvider;
    let cmsisCommands: CmsisCommands;
    let serialMonitorExtension: IExtensionApiWrapper<SerialMonitorApi>;

    const mockWorkspaceUri = vscode.Uri.file('/fake-workspace');

    beforeEach(() => {
        solutionManager = {
            workspaceFolder: mockWorkspaceUri,
        } as unknown as SolutionManager;

        debugLaunchProvider = {
            activeLaunchConfiguration: 'DebugLaunch',
            activeAttachConfiguration: 'AttachDebug',
        } as DebugLaunchProvider;

        configProvider = configurationProviderFactory({});
        commandsProvider = {} as CommandsProvider;
        serialMonitorExtension = extensionApiWrapperFactory<SerialMonitorApi>();
        cmsisCommands = new CmsisCommands(configProvider, commandsProvider, solutionManager, debugLaunchProvider, serialMonitorExtension);

        jest.spyOn(cmsisCommands, 'getTasksFromWorkspace')
            .mockImplementation(async (): Promise<vscode.Task[]> => {
                const createTask = (name: string): vscode.Task => {
                    const mockWorkspaceFolder = { uri: mockWorkspaceUri } as vscode.WorkspaceFolder;
                    return new vscode.Task(
                        { type: 'shell' },
                        mockWorkspaceFolder,
                        name,
                        'Workspace',
                        new vscode.ShellExecution('echo test')
                    );
                };
                return [createTask('CMSIS Load+Run'), createTask('CMSIS Load')];
            });

        const mockConfig: vscode.WorkspaceConfiguration = {
            get: <T>(section: string): T | undefined => {
                if (section === 'configurations') {
                    return [
                        { name: 'DebugLaunch' },
                        { name: 'AttachDebug' },
                    ] as unknown as T;
                }
                return undefined;
            },
            has: () => false,
            inspect: () => undefined,
            update: async () => { },
        };
        jest.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue(mockConfig);

        jest.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('returns early if workspaceFolder is undefined', async () => {
        // redefine the read-only property to simulate undefined
        Object.defineProperty(solutionManager, 'workspaceFolder', {
            get: () => undefined,
            configurable: true,
        });

        const executeSpy = jest.spyOn(vscode.commands, 'executeCommand');
        await cmsisCommands['updateTaskAndLaunchContexts']();

        expect(executeSpy).not.toHaveBeenCalled();
    });

    it('sets context keys correctly based on available tasks and debug configs', async () => {
        const executeSpy = jest.spyOn(vscode.commands, 'executeCommand');

        await cmsisCommands['updateTaskAndLaunchContexts']();

        expect(executeSpy).toHaveBeenCalledWith('setContext', 'hasLoadRunTask', true);
        expect(executeSpy).toHaveBeenCalledWith('setContext', 'hasEraseTask', false);
        expect(executeSpy).toHaveBeenCalledWith('setContext', 'hasRunTask', false);
        expect(executeSpy).toHaveBeenCalledWith('setContext', 'hasLoadTask', true);
        expect(executeSpy).toHaveBeenCalledWith('setContext', 'hasDebugConfig', true);
        expect(executeSpy).toHaveBeenCalledWith('setContext', 'hasAttachConfig', true);
    });
});

describe('CmsisCommands.startDebugging', () => {
    let configProvider: MockConfigurationProvider;
    let cmsisCommands: CmsisCommands;
    let solutionManager: SolutionManager;
    let debugLaunchProvider: DebugLaunchProvider;
    let commandsProvider: CommandsProvider;
    let serialMonitorExtension: IExtensionApiWrapper<SerialMonitorApi>;

    const workspaceFile = setupMockWorkspace();
    const workspaceUri = vscode.Uri.file(path.dirname(workspaceFile));

    beforeEach(() => {
        configProvider = configurationProviderFactory({});
        commandsProvider = {} as CommandsProvider;
        solutionManager = { workspaceFolder: workspaceUri } as SolutionManager;
        debugLaunchProvider = {} as DebugLaunchProvider;
        serialMonitorExtension = extensionApiWrapperFactory<SerialMonitorApi>();
        cmsisCommands = new CmsisCommands(configProvider, commandsProvider, solutionManager, debugLaunchProvider, serialMonitorExtension);

        jest.clearAllMocks();
        (vscode.workspace.getWorkspaceFolder as jest.Mock).mockReturnValue({ uri: workspaceUri });
    });

    it('returns true and focuses debug UI when debugging starts successfully', async () => {
        (vscode.debug.startDebugging as jest.Mock).mockResolvedValue(true);

        const result = await cmsisCommands['startDebugging']('DebugConfig', vscode.workspace.getWorkspaceFolder(workspaceUri)!);

        expect(result).toBe(true);
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('workbench.debug.action.focusRepl');
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('workbench.view.debug');
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('returns false and shows error message when debugging fails to start', async () => {
        (vscode.debug.startDebugging as jest.Mock).mockResolvedValue(false);

        const result = await cmsisCommands['startDebugging']('DebugConfig', vscode.workspace.getWorkspaceFolder(workspaceUri)!);

        expect(result).toBe(false);
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            'Failed to start debugging with configuration "DebugConfig".'
        );
        expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith('workbench.debug.action.focusRepl');
        expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith('workbench.view.debug');
    });
});
