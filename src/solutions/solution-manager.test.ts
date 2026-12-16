/**
 * Copyright 2022-2026 Arm Limited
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

import 'jest';
import * as vscode from 'vscode';
import * as path from 'path';
import yaml from 'yaml';
import { SolutionLoadState, SolutionManagerImpl } from './solution-manager';
import * as manifest from '../manifest';
import { EventEmitter, Event, ExtensionContext, ConfigurationChangeEvent, } from 'vscode';
import { ActiveSolutionTracker } from './active-solution-tracker';
import { waitTimeout } from '../__test__/test-waits';
import { commandsProviderFactory, MockCommandsProvider, } from '../vscode-api/commands-provider.factories';
import { SolutionEventHub, ConvertResultData } from './solution-event-hub';
import { extensionApiProviderFactory } from '../vscode-api/extension-api-provider.factories';
import { EnvironmentManagerApiV1, VcpkgResults } from '@arm-software/vscode-environment-manager';
import { TestDataHandler } from '../__test__/test-data';
import { Board, Device } from '../json-rpc/csolution-rpc-client';
import { csolutionServiceFactory } from '../json-rpc/csolution-rpc-client.factory';
import { SolutionRpcData } from './solution-rpc-data';
import { configurationProviderFactory, MockConfigurationProvider } from '../vscode-api/configuration-provider.factories';
import { EnvironmentManager } from '../desktop/env-manager';
import { CONFIG_ENVIRONMENT_VARIABLES } from '../manifest';
import { ETextFileResult, YamlFile } from '@open-cmsis-pack/cmsis-common';
import { ToolsEnvironment } from './tools-environment';
import { DocManager } from '../doc-manager/doc-manager';
import * as vscodeUtils from '../utils/vscode-utils';


const convertResultData: ConvertResultData = {
    success: true,
    severity: 'success',
    detection: false,
    logMessages: { success: true, errors: [], warnings: [], info: [] },
};

describe('SolutionManager', () => {
    let mockActiveSolutionTracker: {
        activeSolution: string | undefined;
        onDidChangeActiveSolution: Event<void>;
        onActiveSolutionFilesChanged: Event<string>;
    };
    let changeActiveSolutionEmitter: EventEmitter<void>;
    let solutionManager: SolutionManagerImpl;
    let loadStateChangeListener: jest.Mock;
    let changeConfigurationEmitter: EventEmitter<ConfigurationChangeEvent>;
    let commandsProvider: MockCommandsProvider;
    let configurationProviderMock: MockConfigurationProvider;
    let changeSolutionFilesEmitter: EventEmitter<string>;
    let vcpkgActivateEmitter: EventEmitter<VcpkgResults>;
    let environmentManagerApi: Pick<EnvironmentManagerApiV1,
        'onDidActivate' | 'onDidFailActivation' | 'getActiveTools' | 'isActivating'>;
    let environmentManager: EnvironmentManager;
    let eventHub: SolutionEventHub;
    let convertMock: jest.Mock;
    let loadBuildFilesListener: jest.Mock;
    let tmpSolutionsDir: string;
    let testSolutionPath: string;
    let csolutionService: jest.Mocked<ReturnType<typeof csolutionServiceFactory>>;
    let rpcData: SolutionRpcData;
    let cbuildSetupRequestedListener: jest.Mock;
    let writeFile: jest.Mock<void, [string, string]>;
    let saveSpy: jest.SpyInstance;
    let toolsEnvironment: ToolsEnvironment;
    let docManager: DocManager;
    let autoRefreshOnFileChange: boolean | undefined;

    const testDataHandler = new TestDataHandler();

    beforeAll(async () => {
        tmpSolutionsDir = testDataHandler.copyTestDataToTmp('solutions');
        jest.spyOn(vscodeUtils, 'getWorkspaceFolder').mockReturnValue(tmpSolutionsDir);
    });

    afterAll(async () => {
        testDataHandler.dispose();
        jest.restoreAllMocks();
    });

    afterEach(() => {
        saveSpy.mockRestore();
    });

    beforeEach(async () => {
        autoRefreshOnFileChange = undefined;
        jest.mocked(vscode.workspace.getConfiguration).mockReturnValue({
            get: jest.fn((_key: string, defaultValue: unknown) => autoRefreshOnFileChange ?? defaultValue),
        } as unknown as vscode.WorkspaceConfiguration);
        changeConfigurationEmitter = new EventEmitter();
        (
            vscode.workspace as {
                onDidChangeConfiguration: Event<ConfigurationChangeEvent>;
            }
        ).onDidChangeConfiguration = changeConfigurationEmitter.event;

        changeActiveSolutionEmitter = new EventEmitter<void>();
        changeSolutionFilesEmitter = new EventEmitter<string>();

        testSolutionPath = path.join(tmpSolutionsDir, 'USBD', 'USB_Device.csolution.yml');

        mockActiveSolutionTracker = {
            activeSolution: testSolutionPath,
            onDidChangeActiveSolution: changeActiveSolutionEmitter.event,
            onActiveSolutionFilesChanged: changeSolutionFilesEmitter.event,
        };

        eventHub = new SolutionEventHub();
        cbuildSetupRequestedListener = jest.fn();
        eventHub.onDidCbuildSetupRequested(cbuildSetupRequestedListener);
        convertMock = jest.fn(() => {
            setTimeout(() => {
                eventHub.fireConvertCompleted(convertResultData);
            }, 1);
        });
        eventHub.onDidConvertRequested(convertMock);

        vcpkgActivateEmitter = new EventEmitter<VcpkgResults>();
        environmentManagerApi = {
            onDidActivate: vcpkgActivateEmitter.event,
            onDidFailActivation: new EventEmitter<vscode.Uri>().event,
            getActiveTools: jest.fn(),
            isActivating: jest.fn(() => false),
        };

        commandsProvider = commandsProviderFactory();
        csolutionService = csolutionServiceFactory();
        configurationProviderMock = configurationProviderFactory({
            [CONFIG_ENVIRONMENT_VARIABLES]: {},
        });
        const device: Device = { id: 'device-id' };
        const board: Board = { id: 'board-id' };
        csolutionService.getDeviceInfo.mockResolvedValue({ success: true, device });
        csolutionService.getBoardInfo.mockResolvedValue({ success: true, board });
        csolutionService.loadSolution.mockResolvedValue({ success: true });
        csolutionService.getVariables.mockResolvedValue({ success: true, variables: {} });
        rpcData = new SolutionRpcData(csolutionService);
        environmentManager = new EnvironmentManager(configurationProviderMock);
        writeFile = jest.fn();
        const save = YamlFile.prototype.save;
        saveSpy = jest.spyOn(YamlFile.prototype, 'save').mockImplementation(async function (this: YamlFile, fileName?: string) {
            if (path.basename(this.fileName) === 'tools-environment.yml') {
                writeFile(this.fileName, this.stringify());
                return ETextFileResult.Success;
            }
            return save.call(this, fileName);
        });
        jest.spyOn(environmentManager, 'getEnvironmentVariables').mockReturnValue({
            PATH: ['/tools/pyocd', '/tools/toolbox'].join(path.delimiter),
            CMSIS_PACK_ROOT: '/packs',
        });
        jest.spyOn(environmentManager, 'getConfiguredEnvironmentVariables').mockReturnValue({});

        // Mock vscode.workspace.fs.readDirectory to return vcpkg-configuration.json
        // so that owningFolderHasVcpkgConfig() returns true for tests
        jest.spyOn(vscode.workspace.fs, 'readDirectory').mockResolvedValue([
            ['vcpkg-configuration.json', 1], // 1 = FileType.File
        ] as unknown as [string, number][]);

        toolsEnvironment = new ToolsEnvironment(
            environmentManager,
            extensionApiProviderFactory(environmentManagerApi),
        );
        docManager = new DocManager();
        docManager.file.fileName = path.join(tmpSolutionsDir, 'inventory', 'docs.yml');
        jest.spyOn(docManager, 'initialize').mockResolvedValue(ETextFileResult.Unchanged);
        solutionManager = new SolutionManagerImpl(
            mockActiveSolutionTracker as unknown as ActiveSolutionTracker,
            eventHub,
            rpcData,
            commandsProvider,
            extensionApiProviderFactory(environmentManagerApi),
            environmentManager,
            docManager,
            toolsEnvironment,
        );
        loadStateChangeListener = jest.fn();
        solutionManager.onDidChangeLoadState(loadStateChangeListener);
        loadBuildFilesListener = jest.fn();
        solutionManager.onDidSetupCompleted(loadBuildFilesListener);
        await solutionManager.activate({
            subscriptions: [],
        } as unknown as ExtensionContext);
    });

    const activateTestSolution = async (): Promise<void> => {
        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);
    };

    const getLoadedSolutionFile = (suffix: string): string => {
        const file = solutionManager.getCsolution()?.getSolutionYmlFiles().find(filePath => filePath.endsWith(suffix));
        expect(file).toBeDefined();
        return file!;
    };


    it('exposes the injected document manager', () => {
        expect(solutionManager.getDocManager()).toBe(docManager);
    });

    it('register the command on activation', async () => {
        expect(commandsProvider.registerCommand).toHaveBeenCalledTimes(3);
        expect(commandsProvider.registerCommand).toHaveBeenCalledWith(
            manifest.REFRESH_COMMAND_ID,
            expect.any(Function),
            expect.anything(),
        );
        expect(commandsProvider.registerCommand).toHaveBeenCalledWith(
            manifest.REFRESH_SOLUTION_COMMAND_ID,
            solutionManager.refresh,
            solutionManager,
        );
        expect(commandsProvider.registerCommand).toHaveBeenCalledWith(
            'cmsis-csolution.refreshDirty',
            expect.any(Function),
            expect.anything(),
        );
        expect(commandsProvider.executeCommand).toHaveBeenCalledWith('setContext', 'cmsis-csolution.solutionDirty', false);
    });

    it.each([
        manifest.REFRESH_COMMAND_ID,
        manifest.REFRESH_SOLUTION_COMMAND_ID,
    ])('reloads the active solution when %s is executed', async commandId => {
        // Initialize solution state first
        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        const cmsisJsonFile = solutionManager.getCsolution()!.cmsisJsonFile.fileName;
        testDataHandler.rmFile(cmsisJsonFile);

        await commandsProvider.mockRunRegistered(
            commandId,
        );

        await waitTimeout(200);

        const expectedLoadState: SolutionLoadState = {
            solutionPath: testSolutionPath, loaded: true, converted: true, activated: true, dirty: false,
        };

        expect(solutionManager.loadState).toEqual(expectedLoadState);
        expect(solutionManager.getCsolution()!.cmsisJsonFile.exists()).toBe(true);
        expect(convertMock).toHaveBeenLastCalledWith(expect.objectContaining({
            solutionPath: testSolutionPath,
            updateRte: true,
        }));
        const csolution = solutionManager.getCsolution()!;
        const settings = csolution.cmsisJsonFile.getSettings();
        expect(path.resolve(
            path.dirname(csolution.cmsisJsonFile.fileName),
            settings.activeSolution as string
        )).toBe(path.resolve(csolution.solutionPath));
        expect(settings).toEqual(expect.objectContaining({
            activeTarget: 'B-U585I-IOT02A',
        }));
        expect(loadBuildFilesListener).toHaveBeenCalledTimes(2);
        expect(loadBuildFilesListener).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining([
                convertResultData.severity,
                convertResultData.detection,
            ]),
        );
        expect(loadBuildFilesListener).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining([
                convertResultData.severity,
                convertResultData.detection,
            ]),
        );
    });

    it('sets the idle state when there is no active solution', async () => {
        mockActiveSolutionTracker.activeSolution = undefined;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(1);

        const expectedLoadState: SolutionLoadState = { solutionPath: undefined };
        expect(solutionManager.loadState).toEqual(expectedLoadState);
        expect(loadStateChangeListener).toHaveBeenCalledTimes(1);
        expect(loadStateChangeListener).toHaveBeenCalledWith(
            expect.objectContaining({ newState: expectedLoadState }),
        );
    });

    it('marks the solution dirty when a file in the active solution is modified', async () => {
        autoRefreshOnFileChange = false;
        // Initialize solution state first
        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        changeSolutionFilesEmitter.fire(getLoadedSolutionFile('.cproject.yml'));

        await waitTimeout(200);

        const expectedLoadState: SolutionLoadState = {
            solutionPath: testSolutionPath, loaded: true, converted: true, activated: true, dirty: true,
        };
        expect(solutionManager.loadState).toEqual(expectedLoadState);
        expect(loadBuildFilesListener).toHaveBeenCalledTimes(1);
        expect(cbuildSetupRequestedListener).toHaveBeenCalledTimes(1);
        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(convertMock).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                solutionPath: testSolutionPath,
                targetSet: 'B-U585I-IOT02A',
                restartRpc: false,
                updateRte: false,
                lockAbort: true,
            }),
        );
    });

    it('marks a watched solution file dirty without converting or setting up again', async () => {
        autoRefreshOnFileChange = false;
        await activateTestSolution();
        convertMock.mockClear();
        cbuildSetupRequestedListener.mockClear();
        jest.mocked(commandsProvider.executeCommand).mockClear();

        changeSolutionFilesEmitter.fire(getLoadedSolutionFile('.cproject.yml'));
        await waitTimeout(200);

        expect(solutionManager.loadState).toEqual(expect.objectContaining({
            converted: true,
            dirty: true,
        }));
        expect(commandsProvider.executeCommand).toHaveBeenCalledWith('setContext', 'cmsis-csolution.solutionDirty', true);
        expect(convertMock).not.toHaveBeenCalled();
        expect(cbuildSetupRequestedListener).not.toHaveBeenCalled();
    });

    it('automatically converts a watched solution file by default', async () => {
        await activateTestSolution();
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(getLoadedSolutionFile('.cproject.yml'));
        expect(solutionManager.loadState.dirty).toBe(false);
        await waitTimeout(200);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(convertMock).toHaveBeenCalledWith(expect.objectContaining({
            solutionPath: testSolutionPath,
            updateRte: true,
        }));
        expect(solutionManager.loadState).toEqual(expect.objectContaining({ converted: true, dirty: false }));
    });

    it('automatically converts after a used dbgconf file changes', async () => {
        await activateTestSolution();
        const dbgconfPath = path.join(path.dirname(testSolutionPath), '.cmsis', 'Used.Debug+B-U585I-IOT02A.dbgconf');
        jest.spyOn(solutionManager.getCsolution()!, 'getUsedDbgconfFiles').mockReturnValue([dbgconfPath]);
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(dbgconfPath);
        await waitTimeout(200);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(solutionManager.loadState.dirty).toBe(false);
    });

    it.each([
        ['reload', 'automatic', undefined, false],
        ['reload', 'dirty-only', false, true],
        ['load', 'dirty-only', false, false],
    ] as const)('handles a pack %s in %s mode without converting or setting up', async (reason, _mode, autoConvert, expectedDirty) => {
        autoRefreshOnFileChange = autoConvert;
        await activateTestSolution();
        convertMock.mockClear();
        cbuildSetupRequestedListener.mockClear();

        eventHub.firePacksLoaded({ reason });

        expect(solutionManager.loadState).toEqual(expect.objectContaining({ converted: true, dirty: expectedDirty }));
        expect(convertMock).not.toHaveBeenCalled();
        expect(cbuildSetupRequestedListener).not.toHaveBeenCalled();
    });

    it('keeps clean when a watcher notification arrives after a webview save in automatic mode', async () => {
        await activateTestSolution();
        const changedPath = getLoadedSolutionFile('.cproject.yml');
        convertMock.mockClear();
        changeSolutionFilesEmitter.fire(changedPath);
        const completed = new Promise<void>(resolve => {
            const subscription = solutionManager.onDidSetupCompleted(() => {
                subscription.dispose();
                resolve();
            });
        });
        await solutionManager.refresh();
        await completed;
        expect(solutionManager.loadState).toEqual(expect.objectContaining({ converted: true, dirty: false }));

        changeSolutionFilesEmitter.fire(changedPath);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(solutionManager.loadState).toEqual(expect.objectContaining({ converted: true, dirty: false }));
    });

    it('keeps a clean solution clean while conversion is pending', async () => {
        await activateTestSolution();
        convertMock.mockClear();
        convertMock.mockImplementationOnce(() => undefined);
        expect(solutionManager.loadState).toEqual(expect.objectContaining({ converted: true, dirty: false }));

        await solutionManager.refresh();
        await waitTimeout(20);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(solutionManager.loadState).toEqual(expect.objectContaining({ converted: false, dirty: false }));
    });

    it.each([
        ['success', 'success', true],
        ['error', 'error', false],
    ] as const)('clears dirty after %s conversion completes with a newer change', async (_result, severity, success) => {
        autoRefreshOnFileChange = false;
        await activateTestSolution();
        convertMock.mockClear();
        convertMock.mockImplementationOnce(() => undefined);
        solutionManager.markDirty();
        await solutionManager.refresh();
        await waitTimeout(20);
        expect(solutionManager.loadState).toEqual(expect.objectContaining({ converted: false, dirty: true }));
        solutionManager.markDirty();
        eventHub.fireConvertCompleted({ ...convertResultData, severity, success });
        await waitTimeout(20);

        expect(solutionManager.loadState).toEqual(expect.objectContaining({ converted: true, dirty: false }));
    });

    it('waits for debug preparation before publishing conversion completion', async () => {
        await activateTestSolution();
        let finishPreparation!: () => void;
        const preparation = new Promise<void>(resolve => { finishPreparation = resolve; });
        let signalStarted!: () => void;
        const started = new Promise<void>(resolve => { signalStarted = resolve; });
        commandsProvider.executeCommandIfRegistered.mockImplementationOnce(() => {
            signalStarted();
            return preparation;
        });
        loadStateChangeListener.mockClear();
        loadBuildFilesListener.mockClear();
        const completed = solutionManager['handleSolutionConvertCompleted'](convertResultData);
        await started;
        expect(loadStateChangeListener).not.toHaveBeenCalled();
        expect(loadBuildFilesListener).not.toHaveBeenCalled();
        finishPreparation();
        await completed;
        expect(loadStateChangeListener).toHaveBeenCalled();
        expect(loadBuildFilesListener).toHaveBeenCalled();
    });

    it('does not request cbuild setup for an error completion', async () => {
        await activateTestSolution();
        convertMock.mockClear();
        convertMock.mockImplementationOnce(() => undefined);
        solutionManager.markDirty();
        await solutionManager.refresh();
        await waitTimeout(20);
        const setupCount = cbuildSetupRequestedListener.mock.calls.length;

        eventHub.fireConvertCompleted({ ...convertResultData, success: false, severity: 'error' });
        await waitTimeout(20);
        expect(solutionManager.loadState).toEqual(expect.objectContaining({ converted: true, dirty: false }));
        expect(cbuildSetupRequestedListener).toHaveBeenCalledTimes(setupCount);
    });

    it('finishes a conversion after the active solution closes', async () => {
        await activateTestSolution();
        convertMock.mockClear();
        convertMock.mockImplementation(() => undefined);
        let releaseUpdate: () => void = () => undefined;
        const updatePaused = new Promise<void>(resolve => { releaseUpdate = resolve; });
        let notifyUpdateStarted: () => void = () => undefined;
        const updateStarted = new Promise<void>(resolve => { notifyUpdateStarted = resolve; });
        jest.spyOn(rpcData, 'update').mockImplementationOnce(async () => {
            notifyUpdateStarted();
            await updatePaused;
        });

        solutionManager.markDirty();
        await solutionManager.refresh();
        await waitTimeout(20);
        const setupCount = cbuildSetupRequestedListener.mock.calls.length;
        eventHub.fireConvertCompleted(convertResultData);
        await updateStarted;

        mockActiveSolutionTracker.activeSolution = undefined;
        changeActiveSolutionEmitter.fire();
        releaseUpdate();
        await waitTimeout(20);

        expect(solutionManager.loadState.solutionPath).toBeUndefined();
        expect(cbuildSetupRequestedListener).toHaveBeenCalledTimes(setupCount + 1);
    });

    it.each([
        ['cproject', '.cproject.yml'],
        ['clayer', '.clayer.yml'],
        ['cgen', '.cgen.yml'],
    ])('marks the solution dirty when a changed %s file belongs to the active solution', async (_fileType, suffix) => {
        autoRefreshOnFileChange = false;
        await activateTestSolution();
        const changedPath = getLoadedSolutionFile(suffix);
        convertMock.mockClear();
        loadBuildFilesListener.mockClear();

        changeSolutionFilesEmitter.fire(changedPath);
        await waitTimeout(200);

        expect(solutionManager.loadState.dirty).toBe(true);
        expect(convertMock).not.toHaveBeenCalled();
        expect(loadBuildFilesListener).not.toHaveBeenCalled();
    });

    it('marks the solution dirty when an outside workspace file is listed by the active solution model', async () => {
        autoRefreshOnFileChange = false;
        await activateTestSolution();
        const outsideProjectPath = path.join(tmpSolutionsDir, 'external', 'External.cproject.yml');
        jest.spyOn(solutionManager.getCsolution()!, 'getSolutionYmlFiles').mockReturnValue([
            testSolutionPath,
            outsideProjectPath,
        ]);
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(outsideProjectPath);
        await waitTimeout(200);

        expect(convertMock).not.toHaveBeenCalled();
        expect(solutionManager.loadState.dirty).toBe(true);
    });

    it('marks the solution dirty when a changed dbgconf file is used by the active solution', async () => {
        autoRefreshOnFileChange = false;
        await activateTestSolution();
        const dbgconfPath = path.join(path.dirname(testSolutionPath), '.cmsis', 'Used.Debug+B-U585I-IOT02A.dbgconf');
        jest.spyOn(solutionManager.getCsolution()!, 'getUsedDbgconfFiles').mockReturnValue([dbgconfPath]);
        convertMock.mockClear();
        loadBuildFilesListener.mockClear();

        changeSolutionFilesEmitter.fire(dbgconfPath);
        await waitTimeout(200);

        expect(convertMock).not.toHaveBeenCalled();
        expect(loadBuildFilesListener).not.toHaveBeenCalled();
        expect(solutionManager.loadState.dirty).toBe(true);
    });

    it('does not reload when a changed dbgconf file is not used by the active solution', async () => {
        await activateTestSolution();
        const dbgconfPath = path.join(path.dirname(testSolutionPath), '.cmsis', 'Inactive.Debug+B-U585I-IOT02A.dbgconf');
        jest.spyOn(solutionManager.getCsolution()!, 'getUsedDbgconfFiles').mockReturnValue([
            path.join(path.dirname(testSolutionPath), '.cmsis', 'Used.Debug+B-U585I-IOT02A.dbgconf'),
        ]);
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(dbgconfPath);
        await waitTimeout(200);

        expect(convertMock).not.toHaveBeenCalled();
        expect(solutionManager.loadState.dirty).toBe(false);
    });

    it('does not reload for a watched YAML file inside the solution directory when it is not in the active solution model', async () => {
        await activateTestSolution();
        const unrelatedProjectPath = path.join(path.dirname(testSolutionPath), 'Unrelated.cproject.yml');
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(unrelatedProjectPath);
        await waitTimeout(200);

        expect(convertMock).not.toHaveBeenCalled();
        expect(solutionManager.loadState.dirty).toBe(false);
    });

    it('ignores a tracker event for an inactive solution elsewhere in the workspace', async () => {
        await activateTestSolution();
        const inactiveSolutionPath = path.join(tmpSolutionsDir, 'simple', 'test.csolution.yml');
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(inactiveSolutionPath);
        await waitTimeout(200);

        expect(convertMock).not.toHaveBeenCalled();
        expect(solutionManager.loadState.dirty).toBe(false);
    });

    it('keeps dirty state when multiple active solution file changes arrive', async () => {
        autoRefreshOnFileChange = false;
        await activateTestSolution();
        const cprojectPath = getLoadedSolutionFile('.cproject.yml');
        const clayerPath = getLoadedSolutionFile('.clayer.yml');
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(cprojectPath);
        changeSolutionFilesEmitter.fire(clayerPath);
        await waitTimeout(200);

        expect(convertMock).not.toHaveBeenCalled();
        expect(solutionManager.loadState.dirty).toBe(true);
    });

    it('coalesces multiple active solution file changes into one conversion', async () => {
        await activateTestSolution();
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(getLoadedSolutionFile('.cproject.yml'));
        changeSolutionFilesEmitter.fire(getLoadedSolutionFile('.clayer.yml'));
        await waitTimeout(200);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(solutionManager.loadState.dirty).toBe(false);
    });

    it('does not convert or mark dirty when automatic mode is disabled before the pending refresh', async () => {
        await activateTestSolution();
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(getLoadedSolutionFile('.cproject.yml'));
        autoRefreshOnFileChange = false;
        await waitTimeout(200);

        expect(convertMock).not.toHaveBeenCalled();
        expect(solutionManager.loadState.dirty).toBe(false);
    });

    it('allows manual refresh when automatic mode is disabled', async () => {
        autoRefreshOnFileChange = false;
        await activateTestSolution();
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(getLoadedSolutionFile('.cproject.yml'));
        expect(solutionManager.loadState.dirty).toBe(true);
        await commandsProvider.mockRunRegistered('cmsis-csolution.refreshDirty');
        await waitTimeout(20);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(solutionManager.loadState.dirty).toBe(false);
        expect(commandsProvider.executeCommand).toHaveBeenCalledWith('setContext', 'cmsis-csolution.solutionDirty', false);
    });

    it('clears the dirty indicator when the active solution closes or switches', async () => {
        autoRefreshOnFileChange = false;
        await activateTestSolution();
        solutionManager.markDirty();

        mockActiveSolutionTracker.activeSolution = undefined;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(1);
        expect(solutionManager.loadState.solutionPath).toBeUndefined();
        expect(commandsProvider.executeCommand).toHaveBeenLastCalledWith('setContext', 'cmsis-csolution.solutionDirty', false);

        await activateTestSolution();
        solutionManager.markDirty();
        const nextSolutionPath = path.join(tmpSolutionsDir, 'simple', 'test.csolution.yml');
        mockActiveSolutionTracker.activeSolution = nextSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(1);
        expect(solutionManager.loadState.solutionPath).toBe(nextSolutionPath);
        expect(commandsProvider.executeCommand).toHaveBeenLastCalledWith('setContext', 'cmsis-csolution.solutionDirty', false);
    });

    it('cancels a pending refresh when the active solution closes', async () => {
        await activateTestSolution();
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(getLoadedSolutionFile('.cproject.yml'));
        mockActiveSolutionTracker.activeSolution = undefined;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        expect(convertMock).not.toHaveBeenCalled();
        expect(solutionManager.loadState.solutionPath).toBeUndefined();
    });

    it('cancels a pending refresh when switching solutions', async () => {
        await activateTestSolution();
        convertMock.mockClear();

        changeSolutionFilesEmitter.fire(getLoadedSolutionFile('.cproject.yml'));
        const nextSolutionPath = path.join(tmpSolutionsDir, 'simple', 'test.csolution.yml');
        mockActiveSolutionTracker.activeSolution = nextSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(convertMock).toHaveBeenCalledWith(expect.objectContaining({ solutionPath: nextSolutionPath }));
        expect(solutionManager.loadState.solutionPath).toBe(nextSolutionPath);
    });

    it('loads the new solution when the active solution is changed', async () => {
        const newSolutionPath = testSolutionPath;
        // path.join(tmpSolutionsDir, 'targetSet', 'TargetSets.csolution.yml');
        mockActiveSolutionTracker.activeSolution = newSolutionPath;
        changeActiveSolutionEmitter.fire();

        await waitTimeout(200);

        const expectedLoadingState: SolutionLoadState = {
            solutionPath: newSolutionPath, loaded: true,
        };
        expect(loadStateChangeListener).toHaveBeenCalledWith(
            expect.objectContaining({ newState: expectedLoadingState }),
        );
        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(convertMock).toHaveBeenCalledWith(
            expect.objectContaining({
                solutionPath: newSolutionPath,
            })
        );
        expect(loadBuildFilesListener).toHaveBeenCalled();
        expect(loadBuildFilesListener).toHaveBeenCalledWith(
            expect.objectContaining([
                convertResultData.severity,
                convertResultData.detection,
            ]),
        );
    });

    it.each([false, true])('preserves the document inventory when the pack root changes with activated=%s', async activated => {
        if (activated) {
            await activateTestSolution();
        }
        await environmentManager.activate({
            subscriptions: [],
            environmentVariableCollection: {
                clear: jest.fn(),
                prepend: jest.fn(),
                replace: jest.fn(),
            } as unknown as vscode.GlobalEnvironmentVariableCollection,
        } as unknown as ExtensionContext);

        const inventoryFileName = docManager.file.fileName;
        const packRoot = path.join(tmpSolutionsDir, 'changed-packs');
        jest.mocked(environmentManager.getEnvironmentVariables).mockReturnValue({ CMSIS_PACK_ROOT: packRoot });
        configurationProviderMock.getConfigVariableOrDefault.mockReturnValue({ CMSIS_PACK_ROOT: packRoot });
        convertMock.mockClear();
        configurationProviderMock.fireOnChangeConfiguration(CONFIG_ENVIRONMENT_VARIABLES);
        await waitTimeout(600);

        expect(docManager.initialize).not.toHaveBeenCalled();
        expect(docManager.file.fileName).toBe(inventoryFileName);
        if (activated) {
            // environment changes re-convert automatically once a solution is activated
            expect(convertMock).toHaveBeenCalledTimes(1);
        } else {
            expect(convertMock).not.toHaveBeenCalled();
        }
    });

    it('automatically re-converts with restartRpc when envVars change after solution is activated', async () => {
        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        await environmentManager.activate({
            subscriptions: [],
            environmentVariableCollection: {
                clear: jest.fn(),
                prepend: jest.fn(),
                replace: jest.fn(),
            } as unknown as vscode.GlobalEnvironmentVariableCollection,
        } as unknown as ExtensionContext);

        convertMock.mockClear();
        // An environment change is not a file change: it re-converts even with auto-refresh disabled.
        autoRefreshOnFileChange = false;
        configurationProviderMock.getConfigVariableOrDefault.mockReturnValue({
            NEW_VAR: 'new_value',
        });
        configurationProviderMock.fireOnChangeConfiguration(CONFIG_ENVIRONMENT_VARIABLES);
        await waitTimeout(800);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(convertMock).toHaveBeenLastCalledWith(
            expect.objectContaining({
                solutionPath: testSolutionPath,
                updateRte: true,
                restartRpc: true,
                lockAbort: false,
            }),
        );
        expect(solutionManager.loadState.dirty).toBe(false);
    });

    it('fires updatedCompileCommands when cbuild completes', async () => {
        const updatedCompileCommandsListener = jest.fn();
        solutionManager.onUpdatedCompileCommands(updatedCompileCommandsListener);

        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        // Reset mock to count only cbuild event
        updatedCompileCommandsListener.mockClear();

        // Fire cbuild completion event
        const cbuildData = { success: true, severity: 'success' as const, toolsOutputMessages: [] };
        eventHub.fireCbuildCompleted(cbuildData);

        expect(updatedCompileCommandsListener).toHaveBeenCalledTimes(1);
    });

    it('fires setup completed event with detection=false when cbuild completes with warning', async () => {
        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        // Reset mock to count only cbuild event
        loadBuildFilesListener.mockClear();

        const cbuildData = { success: true, severity: 'warning' as const, toolsOutputMessages: [] };
        eventHub.fireCbuildCompleted(cbuildData);

        expect(loadBuildFilesListener).toHaveBeenCalledTimes(1);
        expect(loadBuildFilesListener).toHaveBeenCalledWith(['warning', false]);
    });

    it('fires setup completed event with detection=false when cbuild completes with error', async () => {
        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        // Reset mock to count only cbuild event
        loadBuildFilesListener.mockClear();

        const cbuildData = { success: false, severity: 'error' as const, toolsOutputMessages: [] };
        eventHub.fireCbuildCompleted(cbuildData);

        expect(loadBuildFilesListener).toHaveBeenCalledTimes(1);
        expect(loadBuildFilesListener).toHaveBeenCalledWith(['error', false]);
    });

    it('does not fire setup completed event when cbuild completes with success', async () => {
        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        // Reset mock to count only cbuild event
        loadBuildFilesListener.mockClear();

        const cbuildData = { success: true, severity: 'success' as const, toolsOutputMessages: [] };
        eventHub.fireCbuildCompleted(cbuildData);

        expect(loadBuildFilesListener).not.toHaveBeenCalled();
    });

    it('requests cbuild setup when conversion completes without detection and without error', async () => {
        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        expect(cbuildSetupRequestedListener).toHaveBeenCalledTimes(1);
    });

    it('writes the tools environment when conversion fails', async () => {
        convertMock.mockImplementationOnce(() => {
            setTimeout(() => {
                eventHub.fireConvertCompleted({
                    success: false,
                    severity: 'error',
                    detection: false,
                    logMessages: { success: false, errors: ['conversion failed'], warnings: [], info: [] },
                });
            }, 1);
        });

        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        expect(writeFile).toHaveBeenCalledWith(
            path.join(path.dirname(testSolutionPath), '.cmsis', 'tools-environment.yml'),
            expect.any(String),
        );
    });

    it('continues conversion completion when writing the tools environment fails', async () => {
        const writeError = new Error('write failed');
        writeFile.mockImplementationOnce(() => { throw writeError; });
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

        await activateTestSolution();

        expect(loadBuildFilesListener).toHaveBeenCalledWith(['success', false]);
        expect(cbuildSetupRequestedListener).toHaveBeenCalledTimes(1);
        expect(consoleErrorSpy).toHaveBeenCalledWith(
            `Failed to write tools environment for '${testSolutionPath}'`,
            expect.objectContaining({ message: expect.stringContaining('write failed') }),
        );
        consoleErrorSpy.mockRestore();
    });

    it('continues conversion when queueing the tools environment write fails', async () => {
        const queueError = new Error('queue failed');
        const captureSpy = jest.spyOn(toolsEnvironment, 'captureAndQueueWrite').mockRejectedValueOnce(queueError);
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

        try {
            await activateTestSolution();

            expect(captureSpy).toHaveBeenCalledWith(testSolutionPath);
            expect(convertMock).toHaveBeenCalledTimes(1);
            expect(consoleErrorSpy).toHaveBeenCalledWith(
                `Failed to queue tools environment write for '${testSolutionPath}'`,
                queueError,
            );
        } finally {
            captureSpy.mockRestore();
            consoleErrorSpy.mockRestore();
        }
    });

    it('defers conversion until tool activation settles and captures activation variables', async () => {
        const armclangRoot = path.join('/home/user', '.vcpkg', 'artifacts', 'registry', 'compilers.arm.armclang', '6.24.0');
        const armclangBin = path.join(armclangRoot, 'bin');
        const builtInToolboxBin = path.join(manifest.CMSIS_TOOLBOX_FOLDER, 'bin');
        const toPortablePath = (value: string): string => value.replace(/\\/g, '/');
        let releaseActivation!: () => void;
        const waitSpy = jest.spyOn(environmentManager, 'waitForToolActivation')
            .mockImplementationOnce(() => new Promise<void>(resolve => { releaseActivation = resolve; }));

        const activation = activateTestSolution();
        await waitTimeout(100);

        // the initial conversion is deferred while activation is in flight
        expect(convertMock).not.toHaveBeenCalled();
        expect(writeFile).not.toHaveBeenCalled();
        expect(solutionManager.loadState.loaded).toBe(true);

        jest.spyOn(environmentManager, 'vcpkgResults', 'get').mockReturnValue({
            version: 1,
            variables: {
                AC6_TOOLCHAIN_6_24_0: armclangBin,
            },
            paths: {
                PATH: [armclangBin],
            },
            tools: {
                AC6_TOOLCHAIN_6_24_0: armclangBin,
            },
        });
        releaseActivation();
        await activation;
        await waitTimeout(10);

        expect(waitSpy).toHaveBeenCalled();
        expect(convertMock).toHaveBeenCalledTimes(1);
        const content = writeFile.mock.calls[0][1];
        expect(yaml.parse(content)).toMatchObject({
            'cmsis-tools-environment': {
                environment: {
                    path: [builtInToolboxBin, armclangBin].map(toPortablePath),
                    variables: {
                        CMSIS_PACK_ROOT: '/packs',
                        AC6_TOOLCHAIN_6_24_0: toPortablePath(armclangBin),
                    },
                },
                tools: expect.arrayContaining([
                    expect.objectContaining({
                        name: 'compilers.arm.armclang',
                        version: '6.24.0',
                        directory: toPortablePath(armclangRoot),
                    }),
                ]),
            },
        });
    });

    it('supersedes a deferred conversion when the active solution switches during the wait', async () => {
        const otherSolutionPath = path.join(tmpSolutionsDir, 'simple', 'test.csolution.yml');
        let releaseActivation!: () => void;
        jest.spyOn(environmentManager, 'waitForToolActivation')
            .mockImplementationOnce(() => new Promise<void>(resolve => { releaseActivation = resolve; }));

        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(100);
        expect(convertMock).not.toHaveBeenCalled();

        mockActiveSolutionTracker.activeSolution = otherSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(convertMock).toHaveBeenLastCalledWith(
            expect.objectContaining({ solutionPath: otherSolutionPath }));

        releaseActivation();
        await waitTimeout(100);

        // the superseded wait must not convert the previous solution
        expect(convertMock).toHaveBeenCalledTimes(1);
    });

    it('publishes the disk-loaded state before RPC enrichment completes', async () => {
        let releaseRpc!: () => void;
        csolutionService.loadSolution.mockImplementation(() =>
            new Promise(resolve => { releaseRpc = () => resolve({ success: true }); }));

        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(100);

        expect(solutionManager.loadState.loaded).toBe(true);
        expect(convertMock).not.toHaveBeenCalled();

        releaseRpc();
        await waitTimeout(100);

        expect(convertMock).toHaveBeenCalledTimes(1);
    });

    it('rebinds the environment scope to the owning folder when the active solution changes', async () => {
        const setScopeSpy = jest.spyOn(environmentManager, 'setActiveScope');

        await activateTestSolution();

        // vscode-uri normalizes the Windows drive letter
        const scope = setScopeSpy.mock.calls[0][0];
        expect(scope?.fsPath.toLowerCase()).toBe(path.dirname(testSolutionPath).toLowerCase());
    });

    it('carries an RPC restart into the first convert after a cross-folder solution switch', async () => {
        const otherSolutionPath = path.join(tmpSolutionsDir, 'simple', 'test.csolution.yml');
        await activateTestSolution();
        expect(convertMock).toHaveBeenLastCalledWith(expect.objectContaining({ restartRpc: false }));

        convertMock.mockClear();
        mockActiveSolutionTracker.activeSolution = otherSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(800);

        expect(convertMock).toHaveBeenCalledWith(expect.objectContaining({
            solutionPath: otherSolutionPath,
            restartRpc: true,
        }));
    });

    it('consumes a pre-conversion environment change as an RPC restart for the deferred convert', async () => {
        let releaseActivation!: () => void;
        jest.spyOn(environmentManager, 'waitForToolActivation')
            .mockImplementationOnce(() => new Promise<void>(resolve => { releaseActivation = resolve; }));

        const activation = activateTestSolution();
        await waitTimeout(100);
        expect(convertMock).not.toHaveBeenCalled();

        await environmentManager.activate({
            subscriptions: [],
            environmentVariableCollection: {
                clear: jest.fn(),
                prepend: jest.fn(),
                replace: jest.fn(),
            } as unknown as vscode.GlobalEnvironmentVariableCollection,
        } as unknown as ExtensionContext);
        configurationProviderMock.getConfigVariableOrDefault.mockReturnValue({ NEW_VAR: 'new_value' });
        configurationProviderMock.fireOnChangeConfiguration(CONFIG_ENVIRONMENT_VARIABLES);

        releaseActivation();
        await activation;
        await waitTimeout(100);

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(convertMock).toHaveBeenLastCalledWith(
            expect.objectContaining({ solutionPath: testSolutionPath, restartRpc: true }));
    });

    it('does not request cbuild setup when conversion completes with detection=true', async () => {
        convertMock.mockImplementationOnce(() => {
            setTimeout(() => {
                eventHub.fireConvertCompleted({
                    success: true,
                    severity: 'success',
                    detection: true,
                    logMessages: { success: true, errors: [], warnings: [], info: [] },
                });
            }, 1);
        });

        mockActiveSolutionTracker.activeSolution = testSolutionPath;
        changeActiveSolutionEmitter.fire();
        await waitTimeout(200);

        expect(cbuildSetupRequestedListener).not.toHaveBeenCalled();
        expect(writeFile).toHaveBeenCalledWith(
            path.join(path.dirname(testSolutionPath), '.cmsis', 'tools-environment.yml'),
            expect.any(String),
        );
    });
});
