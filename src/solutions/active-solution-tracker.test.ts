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
import {
    ActiveSolutionTrackerImpl,
    COMMAND_ACTIVATE_SOLUTION,
    COMMAND_DEACTIVATE_SOLUTION,
    COMMAND_GET_SOLUTION_DIR,
    COMMAND_GET_SOLUTION_NAME,
    COMMAND_OPEN_SOLUTION,
    dbgconfFileWatchPattern,
    solutionFileWatchPattern,
} from './active-solution-tracker';
import * as vscode from 'vscode';
import { WorkspaceFolder } from 'vscode';
import { URI } from 'vscode-uri';
import * as path from 'path';
import { waitForEvent, waitTimeout } from '../__test__/test-waits';
import { waitForCondition } from '../__test__/wait-for-condition';
import { commandsProviderFactory, MockCommandsProvider } from '../vscode-api/commands-provider.factories';
import { MockFileWatcherProvider, fileWatcherProviderFactory } from '../vscode-api/file-watcher-provider.factories';
import { MockWorkspaceFoldersProvider, workspaceFoldersProviderFactory } from '../vscode-api/workspace-folders-provider.factories';
import { MockConfigurationProvider, configurationProviderFactory } from '../vscode-api/configuration-provider.factories';
import * as manifest from '../manifest';
import { faker } from '@faker-js/faker';
import { MockWorkspaceFsProvider, workspaceFsProviderFactory } from '../vscode-api/workspace-fs-provider.factories';
import { FileType } from '../vscode-api/workspace-fs-provider';
import { CmsisSettingsJsonFile } from '../global/cmsis-settings-json-file';
import { textFileSystemFactory } from '../__test__/text-file-system';
import { TextFile } from '@open-cmsis-pack/cmsis-common/text-file';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';

const WORKSPACE_PATH = __dirname;

const SOLUTION_URI_DEFAULT = URI.file(path.join(WORKSPACE_PATH, 'test.csolution.yml'));
const SOLUTION_URI_FOO = URI.file(path.join(WORKSPACE_PATH, 'foo', 'Foo.csolution.yml'));
const SOLUTION_URI_BAR = URI.file(path.join(WORKSPACE_PATH, 'bar', 'Bar.csolution.yml'));
const SOLUTION_URI_BAZ = URI.file(path.join(WORKSPACE_PATH, 'baz', 'Baz.csolution.yml'));
const SOLUTION_URI_NEW = URI.file(path.join(WORKSPACE_PATH, 'new', 'New.csolution.yml'));

describe('ActiveSolutionTracker', () => {
    let changeActiveListener: jest.Mock;
    let activeSolutionTracker: ActiveSolutionTrackerImpl;
    let context: { subscriptions: Array<{ dispose: () => Promise<void> }>, workspaceState: { get: jest.Mock, update: jest.Mock }, extension: { activate: jest.Mock } };
    let commandsProvider: MockCommandsProvider;
    let fileWatcherProvider: MockFileWatcherProvider;
    let workspaceFoldersProvider: MockWorkspaceFoldersProvider;
    let workspaceFsProvider: MockWorkspaceFsProvider;
    let configurationProvider: MockConfigurationProvider;

    beforeEach(() => {
        (vscode.workspace as { workspaceFolders: WorkspaceFolder[] | undefined }).workspaceFolders = [
            { uri: URI.file(WORKSPACE_PATH) } as WorkspaceFolder
        ];

        context = {
            subscriptions: [],
            workspaceState: { get: jest.fn(), update: jest.fn() },
            extension: {
                activate: jest.fn().mockImplementation(() => waitTimeout(2)),
            },
        };

        changeActiveListener = jest.fn();

        commandsProvider = commandsProviderFactory();
        fileWatcherProvider = fileWatcherProviderFactory();
        workspaceFoldersProvider = workspaceFoldersProviderFactory([{ uri: URI.file(WORKSPACE_PATH), name: 'Workspace Folder 1', index: 1 }]);
        configurationProvider = configurationProviderFactory();
        workspaceFsProvider = workspaceFsProviderFactory();

        workspaceFoldersProvider.findFiles.mockResolvedValue([
            SOLUTION_URI_FOO,
            SOLUTION_URI_BAR,
            SOLUTION_URI_DEFAULT,
        ]);

        activeSolutionTracker = new ActiveSolutionTrackerImpl(
            commandsProvider,
            fileWatcherProvider,
            workspaceFoldersProvider,
            workspaceFsProvider,
            configurationProvider,
            0
        );

        activeSolutionTracker.onDidChangeActiveSolution(changeActiveListener);
    });

    afterEach(async () => {
        for (const { dispose } of context.subscriptions) {
            await dispose();
        }
        jest.restoreAllMocks();
    });

    const mockCmsisActiveSolution = (
        activeSolution: unknown,
        loadResult = ETextFileResult.Success,
    ) => {
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'exists').mockReturnValue(true);
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'load').mockResolvedValue(loadResult);
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'get').mockReturnValue(activeSolution as never);
    };

    it('searches immediately on activation, including any pending file watcher refresh', async () => {
        jest.useFakeTimers();
        try {
            context.extension.activate.mockResolvedValue(undefined);
            const activation = activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
            fileWatcherProvider.mockFireEvent(ActiveSolutionTrackerImpl.GLOB_PATTERN, SOLUTION_URI_FOO.fsPath, 'create');
            await activation;
            expect(workspaceFoldersProvider.findFiles).toHaveBeenCalledTimes(1);
            jest.runOnlyPendingTimers();
        } finally {
            jest.useRealTimers();
        }
        expect(workspaceFoldersProvider.findFiles).toHaveBeenCalledTimes(1);
        expect(workspaceFoldersProvider.findFiles).toHaveBeenCalledWith(
            expect.objectContaining({ pattern: ActiveSolutionTrackerImpl.GLOB_PATTERN }),
            ActiveSolutionTrackerImpl.HIDDEN_DIRECTORIES_GLOB,
        );

        const includePattern = workspaceFoldersProvider.findFiles.mock.calls[0][0] as vscode.RelativePattern;
        expect(includePattern.pattern).toEqual(ActiveSolutionTrackerImpl.GLOB_PATTERN);
    });

    it('uses the configured glob pattern for searches', async () => {
        const testGlobPattern = `**/${faker.system.commonFileName()}`;
        configurationProvider.getConfigVariable.mockImplementation((name: string) => name === manifest.CONFIG_EXCLUDE ? testGlobPattern : undefined);

        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForCondition(
            async () => workspaceFoldersProvider.findFiles.mock.calls.length > 0,
            'solution file search to complete',
            200,
        );

        expect(workspaceFoldersProvider.findFiles).toHaveBeenCalledTimes(1);
        expect(workspaceFoldersProvider.findFiles).toHaveBeenCalledWith(
            expect.objectContaining({ pattern: ActiveSolutionTrackerImpl.GLOB_PATTERN }),
            `{${ActiveSolutionTrackerImpl.HIDDEN_DIRECTORIES_GLOB},${testGlobPattern}}`,
        );

        const includePattern = workspaceFoldersProvider.findFiles.mock.calls[0][0] as vscode.RelativePattern;
        expect(includePattern.pattern).toEqual(ActiveSolutionTrackerImpl.GLOB_PATTERN);
    });

    it('sets the given solution as active before the initial refresh completes', async () => {
        let resolveExtensionActivation: () => void;
        const extensionActivation = new Promise<void>(resolve => {
            resolveExtensionActivation = resolve;
        });

        context.extension.activate.mockReturnValue(extensionActivation);

        const activeSolutionChanged = waitForEvent(activeSolutionTracker.onDidChangeActiveSolution);

        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, SOLUTION_URI_FOO.fsPath);
        await activeSolutionChanged;

        expect(activeSolutionTracker.activeSolution).toEqual(SOLUTION_URI_FOO.fsPath);
        expect(changeActiveListener).toHaveBeenCalledTimes(1);

        resolveExtensionActivation!();
    });

    it('updates when the configured glob pattern changes', async () => {
        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForCondition(
            async () => workspaceFoldersProvider.findFiles.mock.calls.length > 0,
            'initial solution file search to complete',
            200,
        );

        expect(configurationProvider.onChangeConfiguration).toHaveBeenCalledTimes(1);
        expect(configurationProvider.onChangeConfiguration).toHaveBeenCalledWith(expect.any(Function), manifest.CONFIG_EXCLUDE);

        workspaceFoldersProvider.findFiles.mockClear();

        const testGlobPattern = `**/${faker.system.commonFileName()}`;
        workspaceFoldersProvider.findFiles.mockResolvedValue([SOLUTION_URI_BAZ]);
        configurationProvider.getConfigVariable.mockImplementation((name: string) => name === manifest.CONFIG_EXCLUDE ? testGlobPattern : undefined);
        configurationProvider.onChangeConfiguration.mock.calls[0][0]();
        await waitForCondition(
            async () => workspaceFoldersProvider.findFiles.mock.calls.length > 0,
            'solution file search after configuration change',
            200,
        );

        expect(workspaceFoldersProvider.findFiles).toHaveBeenCalledTimes(1);
        expect(workspaceFoldersProvider.findFiles).toHaveBeenCalledWith(
            expect.objectContaining({ pattern: ActiveSolutionTrackerImpl.GLOB_PATTERN }),
            `{${ActiveSolutionTrackerImpl.HIDDEN_DIRECTORIES_GLOB},${testGlobPattern}}`,
        );

        const includePattern = workspaceFoldersProvider.findFiles.mock.calls[0][0] as vscode.RelativePattern;
        expect(includePattern.pattern).toEqual(ActiveSolutionTrackerImpl.GLOB_PATTERN);
    });

    it('keeps results from other workspace folders when one folder search fails', async () => {
        const workspaceFolder1 = { uri: URI.file(path.join(WORKSPACE_PATH, 'workspace-1')), name: 'Workspace Folder 1', index: 0 } as WorkspaceFolder;
        const workspaceFolder2 = { uri: URI.file(path.join(WORKSPACE_PATH, 'workspace-2')), name: 'Workspace Folder 2', index: 1 } as WorkspaceFolder;
        workspaceFoldersProvider.updateWorkspaceFolders([workspaceFolder1, workspaceFolder2]);

        workspaceFoldersProvider.findFiles
            .mockRejectedValueOnce(new Error('mock folder search failure'))
            .mockResolvedValueOnce([SOLUTION_URI_BAZ]);

        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForCondition(
            async () => activeSolutionTracker.solutions.length === 1,
            'solution file search to keep results from successful folders',
            200,
        );

        expect(workspaceFoldersProvider.findFiles).toHaveBeenCalledTimes(2);
        expect(activeSolutionTracker.solutions).toEqual([SOLUTION_URI_BAZ.fsPath]);
    });

    describe('activated with no solutions in the workspace', () => {
        beforeEach(async () => {
            workspaceFoldersProvider.findFiles.mockResolvedValue([]);

            activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
            await waitForCondition(
                async () => workspaceFoldersProvider.findFiles.mock.calls.length > 0,
                'solution file search to complete in empty workspace',
                200,
            );
        });

        it('has no solutions or active solution', () => {
            expect(activeSolutionTracker.solutions).toEqual([]);
            expect(activeSolutionTracker.activeSolution).toBeUndefined();
            expect(changeActiveListener).not.toHaveBeenCalled();
        });

        it('updates ACTIVE_SOLUTION_STATE to none', () => {
            expect(commandsProvider.executeCommand).toHaveBeenCalledWith('setContext', ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_STATE, 'none');
        });
    });

    describe('activated with solutions in the workspace and no previous selection', () => {
        beforeEach(async () => {
            activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
            await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution);
        });

        it('selects the first solution as active', () => {
            expect(activeSolutionTracker.solutions).toEqual([
                SOLUTION_URI_BAR.fsPath,
                SOLUTION_URI_FOO.fsPath,
                SOLUTION_URI_DEFAULT.fsPath,
            ]);

            expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_DEFAULT.fsPath);
            expect(changeActiveListener).toHaveBeenCalled();
        });

        it('updates ACTIVE_SOLUTION_STATE to active', () => {
            expect(commandsProvider.executeCommand).toHaveBeenCalledWith('setContext', ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_STATE, 'active');
        });
    });

    it('uses activeSolution from cmsis.json as the default solution', async () => {
        mockCmsisActiveSolution('../foo/Foo.csolution.yml');

        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution, undefined, 200);

        expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_FOO.fsPath);
    });

    it.each([
        42,
        '',
        '../stale/Stale.csolution.yml',
    ])('uses the existing root solution when cmsis.json has no valid discovered solution: %p', async configuredSolution => {
        mockCmsisActiveSolution(configuredSolution);

        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution, undefined, 200);

        expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_DEFAULT.fsPath);
    });

    it('uses the first valid folder-local default in workspace order', async () => {
        const firstWorkspaceFolder = { uri: URI.file(path.join(WORKSPACE_PATH, 'workspace-1')), name: 'Workspace Folder 1', index: 0 } as WorkspaceFolder;
        const secondWorkspaceFolder = { uri: URI.file(path.join(WORKSPACE_PATH, 'workspace-2')), name: 'Workspace Folder 2', index: 1 } as WorkspaceFolder;
        const firstSolution = URI.file(path.join(firstWorkspaceFolder.uri.fsPath, 'First.csolution.yml'));
        const secondSolution = URI.file(path.join(secondWorkspaceFolder.uri.fsPath, 'Second.csolution.yml'));
        workspaceFoldersProvider.updateWorkspaceFolders([firstWorkspaceFolder, secondWorkspaceFolder]);
        workspaceFoldersProvider.findFiles
            .mockResolvedValueOnce([firstSolution])
            .mockResolvedValueOnce([secondSolution]);
        let cmsisJsonPath: string | undefined;
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'exists').mockImplementation(function (this: CmsisSettingsJsonFile) {
            cmsisJsonPath = this.fileName;
            return true;
        });
        const loadCmsisJson = jest.spyOn(CmsisSettingsJsonFile.prototype, 'load').mockResolvedValue(ETextFileResult.Success);
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'get').mockReturnValue('../First.csolution.yml');

        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution, undefined, 200);

        expect(loadCmsisJson).toHaveBeenCalledTimes(1);
        expect(cmsisJsonPath).toBe(path.join(firstWorkspaceFolder.uri.fsPath, '.vscode', 'cmsis.json'));
        expect(activeSolutionTracker.activeSolution).toBe(firstSolution.fsPath);
    });

    it.each(['missing', 'error', 'stale', 'other folder'])('uses a later folder default when the first is %s', async firstDefault => {
        const firstFolder = { uri: URI.file(path.join(WORKSPACE_PATH, 'first')), name: 'First', index: 0 };
        const secondFolder = { uri: URI.file(path.join(WORKSPACE_PATH, 'second')), name: 'Second', index: 1 };
        const firstSolution = URI.file(path.join(firstFolder.uri.fsPath, 'First.csolution.yml'));
        const secondSolution = URI.file(path.join(secondFolder.uri.fsPath, 'nested', 'Second.csolution.yml'));
        workspaceFoldersProvider.updateWorkspaceFolders([firstFolder, secondFolder]);
        workspaceFoldersProvider.findFiles
            .mockResolvedValueOnce([firstSolution])
            .mockResolvedValueOnce([secondSolution]);
        const firstSettings = path.join(firstFolder.uri.fsPath, '.vscode', 'cmsis.json');
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'exists').mockImplementation(function (this: CmsisSettingsJsonFile) {
            return this.fileName !== firstSettings || firstDefault !== 'missing';
        });
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'load').mockImplementation(async function (this: CmsisSettingsJsonFile) {
            return this.fileName === firstSettings && firstDefault === 'error'
                ? ETextFileResult.Error : ETextFileResult.Success;
        });
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'get').mockImplementation(function (this: CmsisSettingsJsonFile) {
            return this.fileName === firstSettings
                ? (firstDefault === 'other folder' ? '../../second/nested/Second.csolution.yml' : '../stale.csolution.yml')
                : '../nested/Second.csolution.yml';
        });

        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution, undefined, 200);

        expect(activeSolutionTracker.activeSolution).toBe(secondSolution.fsPath);
    });

    it('uses the existing root solution when cmsis.json cannot be loaded', async () => {
        mockCmsisActiveSolution('../foo/Foo.csolution.yml', ETextFileResult.Error);

        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution, undefined, 200);

        expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_DEFAULT.fsPath);
    });

    describe('activated with solutions in the workspace and an existing previous selection', () => {
        beforeEach(async () => {
            mockCmsisActiveSolution('../bar/Bar.csolution.yml');
            context.workspaceState.get.mockImplementation(
                key => key === ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_KEY ? SOLUTION_URI_FOO.fsPath : undefined
            );

            activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
            await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution, undefined, 200);
        });

        it('preserves the previous selection', () => {
            expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_FOO.fsPath);
            expect(changeActiveListener).toHaveBeenCalled();
        });
    });

    describe('activated with solutions in the workspace and a non existing previous selection', () => {
        beforeEach(async () => {
            context.workspaceState.get.mockImplementation(
                key => key === ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_KEY ? URI.file(path.join(WORKSPACE_PATH, 'baz', 'Baz.csolution.yml')).fsPath : undefined
            );

            activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
            await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution, undefined, 200);
        });

        it('selects the first solution as active', () => {
            expect(activeSolutionTracker.solutions).toEqual([
                SOLUTION_URI_BAR.fsPath,
                SOLUTION_URI_FOO.fsPath,
                SOLUTION_URI_DEFAULT.fsPath,
            ]);

            expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_DEFAULT.fsPath);
            expect(changeActiveListener).toHaveBeenCalled();
        });
    });

    describe('activated with solutions in the workspace and explicit previous close', () => {
        beforeEach(async () => {
            mockCmsisActiveSolution('../foo/Foo.csolution.yml');
            context.workspaceState.get.mockImplementation(
                key => key === ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_STATE_KEY ? 'inactive' : undefined
            );

            activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
            await waitForCondition(
                async () => workspaceFoldersProvider.findFiles.mock.calls.length > 0,
                'solution file search to complete in empty workspace',
                200,
            );
        });

        it('selects no solution as active', () => {
            expect(activeSolutionTracker.solutions).toEqual([
                SOLUTION_URI_BAR.fsPath,
                SOLUTION_URI_FOO.fsPath,
                SOLUTION_URI_DEFAULT.fsPath,
            ]);

            expect(activeSolutionTracker.activeSolution).toBeUndefined();
            expect(changeActiveListener).not.toHaveBeenCalled();
        });

        it('updates ACTIVE_SOLUTION_STATE to inactive', () => {
            expect(commandsProvider.executeCommand).toHaveBeenCalledWith('setContext', ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_STATE, 'inactive');
        });
    });

    describe('activated with solutions in workspace subfolders only', () => {
        beforeEach(async () => {
            workspaceFoldersProvider.findFiles.mockResolvedValue([
                SOLUTION_URI_FOO,
                SOLUTION_URI_BAR,
            ]);
        });

        it('selects no active solution', async () => {
            activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
            await waitForCondition(
                async () => activeSolutionTracker.solutions.length === 2,
                'solution file search to complete for subfolder-only workspace',
                200,
            );

            expect(activeSolutionTracker.solutions).toEqual([
                SOLUTION_URI_BAR.fsPath,
                SOLUTION_URI_FOO.fsPath,
            ]);

            expect(activeSolutionTracker.activeSolution).toBeUndefined();
            expect(changeActiveListener).not.toHaveBeenCalled();
        });

        it('does not update ACTIVE_SOLUTION_STATE', () => {
            expect(commandsProvider.executeCommand).not.toHaveBeenCalled();
        });

        it('selects activeSolution from cmsis.json', async () => {
            mockCmsisActiveSolution('../foo/Foo.csolution.yml');

            activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
            await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution, undefined, 200);

            expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_FOO.fsPath);
        });

    });

    it('does not overwrite a command selection while cmsis.json is loading', async () => {
        let resolveSettingsLoad: (result: ETextFileResult) => void;
        const settingsLoad = new Promise<ETextFileResult>(resolve => {
            resolveSettingsLoad = resolve;
        });
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'exists').mockReturnValue(true);
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'load').mockReturnValue(settingsLoad);
        jest.spyOn(CmsisSettingsJsonFile.prototype, 'get').mockReturnValue('../bar/Bar.csolution.yml');
        context.extension.activate.mockResolvedValue(undefined);

        activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForCondition(
            async () => (CmsisSettingsJsonFile.prototype.load as jest.Mock).mock.calls.length > 0,
            'CMSIS settings load to start',
            200,
        );
        await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, SOLUTION_URI_FOO.fsPath);

        resolveSettingsLoad!(ETextFileResult.Success);
        await waitForCondition(
            async () => context.workspaceState.get.mock.calls.length > 0,
            'refresh to complete after CMSIS settings load',
            200,
        );

        expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_FOO.fsPath);
    });

    it.each([
        [COMMAND_OPEN_SOLUTION, SOLUTION_URI_FOO.fsPath],
        [COMMAND_DEACTIVATE_SOLUTION, undefined],
    ])('waits for confirmation before changing the active solution through %s', async (command, nextPath) => {
        let finishConfirmation!: (confirmed: boolean) => void;
        const confirmation = new Promise<boolean>(resolve => { finishConfirmation = resolve; });
        let startConfirmation!: () => void;
        const confirmationStarted = new Promise<void>(resolve => { startConfirmation = resolve; });
        const confirm = jest.fn().mockResolvedValueOnce(false).mockImplementationOnce(() => {
            startConfirmation();
            return confirmation;
        });
        const initialized = waitForEvent(activeSolutionTracker.onDidChangeActiveSolution);
        await activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext, confirm);
        await initialized;
        changeActiveListener.mockClear();
        context.workspaceState.update.mockClear();
        const run = () => commandsProvider.mockRunRegistered<boolean>(command, ...(nextPath ? [nextPath] : []));

        expect(await run()).toBe(false);
        expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_DEFAULT.fsPath);
        expect(changeActiveListener).not.toHaveBeenCalled();
        expect(context.workspaceState.update).not.toHaveBeenCalled();

        const change = run();
        await confirmationStarted;
        expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_DEFAULT.fsPath);
        finishConfirmation(true);
        expect(await change).toBe(true);
        expect(confirm.mock.calls).toEqual([[SOLUTION_URI_DEFAULT.fsPath], [SOLUTION_URI_DEFAULT.fsPath]]);
        expect(activeSolutionTracker.activeSolution).toBe(nextPath);
        expect(changeActiveListener).toHaveBeenCalledTimes(1);
    });

    describe('after activation', () => {
        beforeEach(async () => {
            activeSolutionTracker.activate(context as unknown as vscode.ExtensionContext);
            await waitForEvent(activeSolutionTracker.onDidChangeActiveSolution, undefined, 200);
            changeActiveListener.mockClear();
        });

        it('does not set a non-existing solution active', () => {
            const solutionPath = URI.file(path.join(WORKSPACE_PATH, 'not', 'a', 'File.csolution.yml')).fsPath;
            activeSolutionTracker.activeSolution = solutionPath;

            expect(activeSolutionTracker.activeSolution).not.toBe(solutionPath);
            expect(changeActiveListener).not.toHaveBeenCalled();
        });

        it('sets a new solution as active', async () => {
            const solutionPath = SOLUTION_URI_FOO.fsPath;
            const activeSolutionChanged = waitForEvent(activeSolutionTracker.onDidChangeActiveSolution);
            activeSolutionTracker.activeSolution = solutionPath;
            await activeSolutionChanged;

            expect(activeSolutionTracker.activeSolution).toBe(solutionPath);
            expect(changeActiveListener).toHaveBeenCalled();
        });

        it('does not fire a change event when re-selecting the current active solution', () => {
            const solutionPath = SOLUTION_URI_DEFAULT.fsPath;
            expect(activeSolutionTracker.activeSolution).toBe(solutionPath);

            activeSolutionTracker.activeSolution = solutionPath;

            expect(activeSolutionTracker.activeSolution).toBe(solutionPath);
            expect(changeActiveListener).not.toHaveBeenCalled();
        });

        it('updates the list of solutions when a new solution file is added', async () => {
            workspaceFoldersProvider.findFiles.mockResolvedValue([
                SOLUTION_URI_NEW,
                SOLUTION_URI_FOO,
                SOLUTION_URI_BAR
            ]);

            fileWatcherProvider.mockFireEvent(ActiveSolutionTrackerImpl.GLOB_PATTERN, '/', 'create');

            await waitForCondition(
                async () => activeSolutionTracker.solutions.includes(SOLUTION_URI_NEW.fsPath),
                'solution list to include added solution',
                200,
            );

            expect(activeSolutionTracker.solutions).toEqual([
                SOLUTION_URI_BAR.fsPath,
                SOLUTION_URI_FOO.fsPath,
                SOLUTION_URI_NEW.fsPath
            ]);

        });

        it('updates the list of solutions when a solution file is deleted', async () => {
            workspaceFoldersProvider.findFiles.mockResolvedValue([
                SOLUTION_URI_FOO,
            ]);

            fileWatcherProvider.mockFireEvent('**/*', SOLUTION_URI_BAR.fsPath, 'delete');

            await waitForCondition(
                async () => activeSolutionTracker.solutions.length === 1,
                'solution list to exclude deleted solution',
                200,
            );

            expect(activeSolutionTracker.solutions).toEqual([
                SOLUTION_URI_FOO.fsPath,
            ]);

        });

        it('updates the list of solutions when a folder containing a solution file is deleted', async () => {
            workspaceFoldersProvider.findFiles.mockResolvedValue([
                SOLUTION_URI_FOO,
            ]);

            fileWatcherProvider.mockFireEvent('**/*', path.resolve(SOLUTION_URI_BAR.fsPath, '..'), 'delete');

            await waitForCondition(
                async () => activeSolutionTracker.solutions.length === 1,
                'solution list to exclude solution in deleted folder',
                200,
            );

            expect(activeSolutionTracker.solutions).toEqual([
                SOLUTION_URI_FOO.fsPath,
            ]);

        });

        it('updates the list of solutions when a new workspace folder is added', async () => {
            workspaceFoldersProvider.findFiles.mockResolvedValue([
                SOLUTION_URI_NEW,
                SOLUTION_URI_FOO,
                SOLUTION_URI_BAR
            ]);

            workspaceFoldersProvider.updateWorkspaceFolders([
                { uri: URI.file(__dirname), name: 'Workspace Folder 1', index: 1 },
                { uri: URI.file(__dirname), name: 'Workspace Folder 2', index: 2 }
            ]);

            await waitForCondition(
                async () => activeSolutionTracker.solutions.includes(SOLUTION_URI_NEW.fsPath),
                'solution list to include solution from new workspace folder',
                200,
            );

            expect(activeSolutionTracker.solutions).toEqual([
                SOLUTION_URI_BAR.fsPath,
                SOLUTION_URI_FOO.fsPath,
                SOLUTION_URI_NEW.fsPath
            ]);

        });

        describe('activate command', () => {
            const files = new Map<string, string>();

            beforeEach(() => {
                files.clear();
                for (const uri of [SOLUTION_URI_BAR, SOLUTION_URI_FOO, SOLUTION_URI_DEFAULT]) {
                    files.set(uri.fsPath, 'solution: {}\n');
                }
                TextFile.setFileSystem(textFileSystemFactory(files));
            });

            afterEach(() => TextFile.setFileSystem());

            it('is registered on activation', () => {
                expect(commandsProvider.registerCommand).toHaveBeenCalledWith(COMMAND_ACTIVATE_SOLUTION, expect.any(Function), expect.anything());
            });

            it('sets the given solution as active when passed as an argument', async () => {
                await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, SOLUTION_URI_FOO.fsPath);

                expect(activeSolutionTracker.activeSolution).toEqual(SOLUTION_URI_FOO.fsPath);
                expect(changeActiveListener).toHaveBeenCalledTimes(1);
            });

            it('sets the given URI as active when passed as an argument', async () => {
                await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, SOLUTION_URI_FOO);

                expect(activeSolutionTracker.activeSolution).toEqual(SOLUTION_URI_FOO.fsPath);
                expect(changeActiveListener).toHaveBeenCalledTimes(1);
            });

            it('sets the given solution as active when its containing folder is passed as an argument', async () => {
                const solutionRootPath = path.dirname(SOLUTION_URI_FOO.fsPath);
                const files: [string, FileType][] = [
                    [
                        path.basename(SOLUTION_URI_FOO.fsPath),
                        'file'
                    ]
                ];
                workspaceFsProvider.readDirectory.mockResolvedValue(files);
                await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, solutionRootPath);

                expect(activeSolutionTracker.activeSolution).toEqual(SOLUTION_URI_FOO.fsPath);
                expect(changeActiveListener).toHaveBeenCalledTimes(1);
            });

            it('sets the given solution as active when its containing folder URI is passed as an argument', async () => {
                const files: [string, FileType][] = [
                    [
                        path.basename(SOLUTION_URI_FOO.fsPath),
                        'file'
                    ]
                ];
                workspaceFsProvider.readDirectory.mockResolvedValue(files);
                await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, SOLUTION_URI_FOO);

                expect(activeSolutionTracker.activeSolution).toEqual(SOLUTION_URI_FOO.fsPath);
                expect(changeActiveListener).toHaveBeenCalledTimes(1);
            });

            it('displays different solution descriptions and opens the selected solution', async () => {
                files.set(SOLUTION_URI_BAR.fsPath, 'solution:\n  description: Bar example\n');
                files.set(SOLUTION_URI_FOO.fsPath, 'solution:\n  description: Foo example\n');
                files.set(SOLUTION_URI_DEFAULT.fsPath, 'solution: {}\n');
                const mockShowQuickPick = vscode.window.showQuickPick as jest.Mock;
                mockShowQuickPick.mockImplementation(async items => items[1]);

                await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, undefined);

                expect(mockShowQuickPick.mock.calls[0][0]).toEqual([
                    { label: `bar${path.sep}Bar`, detail: 'Bar example', path: SOLUTION_URI_BAR.fsPath },
                    { label: `foo${path.sep}Foo`, detail: 'Foo example', path: SOLUTION_URI_FOO.fsPath },
                    { label: 'test', detail: undefined, path: SOLUTION_URI_DEFAULT.fsPath },
                ]);
                expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_FOO.fsPath);
            });

            it.each(['', '""', '"   "', '42', '[broken'])(
                'keeps solutions selectable when a description is absent, empty, invalid or malformed: %s',
                async description => {
                    files.set(SOLUTION_URI_BAR.fsPath, `solution:\n  description: ${description}\n`);
                    files.set(SOLUTION_URI_FOO.fsPath, 'solution:\n  description: Valid example\n');
                    const mockShowQuickPick = vscode.window.showQuickPick as jest.Mock;
                    mockShowQuickPick.mockImplementation(async items => items[0]);
                    jest.spyOn(console, 'error').mockImplementation(() => {});

                    await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, undefined);

                    expect(mockShowQuickPick.mock.calls[0][0]).toEqual([
                        { label: `bar${path.sep}Bar`, detail: undefined, path: SOLUTION_URI_BAR.fsPath },
                        { label: `foo${path.sep}Foo`, detail: 'Valid example', path: SOLUTION_URI_FOO.fsPath },
                        { label: 'test', detail: undefined, path: SOLUTION_URI_DEFAULT.fsPath },
                    ]);
                    expect(activeSolutionTracker.activeSolution).toBe(SOLUTION_URI_BAR.fsPath);
                },
            );

            it('shows a quick pick if no solution is passed as an argument', async () => {
                const mockShowQuickPick = vscode.window.showQuickPick as jest.Mock;
                mockShowQuickPick.mockImplementation(async items => items[1]);

                await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, undefined);

                expect(mockShowQuickPick).toHaveBeenCalledTimes(1);
                expect(mockShowQuickPick).toHaveBeenCalledWith([
                    { label: `bar${path.sep}Bar`, detail: undefined, path: SOLUTION_URI_BAR.fsPath },
                    { label: `foo${path.sep}Foo`, detail: undefined, path: SOLUTION_URI_FOO.fsPath },
                    { label: 'test', detail: undefined, path: SOLUTION_URI_DEFAULT.fsPath },
                ], expect.anything());

                expect(activeSolutionTracker.activeSolution).toEqual(SOLUTION_URI_FOO.fsPath);
                expect(changeActiveListener).toHaveBeenCalledTimes(1);
            });

            it('shows a quick pick if a non-URI object is passed as an argument', async () => {
                const mockShowQuickPick = vscode.window.showQuickPick as jest.Mock;
                mockShowQuickPick.mockImplementation(async items => items[1]);

                await commandsProvider.mockRunRegistered(COMMAND_ACTIVATE_SOLUTION, { someKey: 'someValue' });

                expect(mockShowQuickPick).toHaveBeenCalledTimes(1);
                expect(mockShowQuickPick).toHaveBeenCalledWith([
                    { label: `bar${path.sep}Bar`, detail: undefined, path: SOLUTION_URI_BAR.fsPath },
                    { label: `foo${path.sep}Foo`, detail: undefined, path: SOLUTION_URI_FOO.fsPath },
                    { label: 'test', detail: undefined, path: SOLUTION_URI_DEFAULT.fsPath },
                ], expect.anything());

                expect(activeSolutionTracker.activeSolution).toEqual(SOLUTION_URI_FOO.fsPath);
                expect(changeActiveListener).toHaveBeenCalledTimes(1);
            });
        });

        describe('get solution name command', () => {

            it('is registered on activation', () => {
                expect(commandsProvider.registerCommand).toHaveBeenCalledWith(
                    COMMAND_GET_SOLUTION_NAME,
                    expect.any(Function),
                    expect.anything(),
                );
            });

            it('returns the active solution name without csolution.yml', async () => {
                const result = await commandsProvider.mockRunRegistered(
                    COMMAND_GET_SOLUTION_NAME,
                );

                expect(result).toBe('test');
            });

            it('returns the solution name after changing the active solution', async () => {
                await commandsProvider.mockRunRegistered(
                    COMMAND_ACTIVATE_SOLUTION,
                    SOLUTION_URI_FOO.fsPath,
                );

                const solutionName = await commandsProvider.mockRunRegistered(
                    COMMAND_GET_SOLUTION_NAME,
                );

                expect(solutionName).toBe('Foo');
            });
        });

        describe('get solution dir command', () => {

            it('is registered on activation', () => {
                expect(commandsProvider.registerCommand).toHaveBeenCalledWith(
                    COMMAND_GET_SOLUTION_DIR,
                    expect.any(Function),
                    expect.anything(),
                );
            });
            it('returns the directory of the active solution', async () => {
                const result = await commandsProvider.mockRunRegistered(
                    COMMAND_GET_SOLUTION_DIR,
                );

                expect(result).toBe(path.dirname(SOLUTION_URI_DEFAULT.fsPath));
            });
            it('returns the directory of the currently active solution when multiple solutions exist', async () => {
                await commandsProvider.mockRunRegistered(
                    COMMAND_ACTIVATE_SOLUTION,
                    SOLUTION_URI_FOO.fsPath,
                );

                const result = await commandsProvider.mockRunRegistered(
                    COMMAND_GET_SOLUTION_DIR,
                );

                expect(result).toBe(path.dirname(SOLUTION_URI_FOO.fsPath));
            });

            it('should return an absolute solution directory path', async () => {
                const result = await commandsProvider.mockRunRegistered<string>(
                    COMMAND_GET_SOLUTION_DIR,
                );

                expect(path.isAbsolute(result)).toBe(true);
            });

            it('should return undefined when no solution is active', async () => {
                await commandsProvider.mockRunRegistered(COMMAND_DEACTIVATE_SOLUTION);

                const result = await commandsProvider.mockRunRegistered(
                    COMMAND_GET_SOLUTION_DIR,
                );

                expect(result).toBeUndefined();
            });

        });

        describe('deactivate command', () => {
            it('clears the active solution context', async () => {
                await commandsProvider.mockRunRegistered(COMMAND_DEACTIVATE_SOLUTION);

                expect(activeSolutionTracker.activeSolution).toBeUndefined();
                expect(commandsProvider.executeCommand).toHaveBeenCalledWith('setContext', ActiveSolutionTrackerImpl.ACTIVE_SOLUTION, {});
            });
        });
    });
});

const solutionRoot = path.join(__dirname, 'root');
const activeSolution = path.join(solutionRoot, 'My.csolution.yml');

describe('ActiveSolutionTracker solution file watching', () => {
    let fileWatcherProvider: MockFileWatcherProvider;
    let commandsProvider: MockCommandsProvider;
    let workspaceFoldersProvider: MockWorkspaceFoldersProvider;
    let workspaceFsProvider: MockWorkspaceFsProvider;
    let configurationProvider: MockConfigurationProvider;
    let changeListener: jest.Mock;
    let tracker: ActiveSolutionTrackerImpl;
    let context: { subscriptions: Array<{ dispose: () => Promise<void> }>, workspaceState: { get: jest.Mock, update: jest.Mock }, extension: { activate: jest.Mock } };

    beforeEach(async () => {
        context = {
            subscriptions: [],
            workspaceState: { get: jest.fn(), update: jest.fn() },
            extension: {
                activate: jest.fn().mockResolvedValue(undefined),
            },
        };

        fileWatcherProvider = fileWatcherProviderFactory();
        commandsProvider = commandsProviderFactory();
        workspaceFoldersProvider = workspaceFoldersProviderFactory([{ uri: URI.file(solutionRoot), name: 'workspace', index: 0 }]);
        workspaceFsProvider = workspaceFsProviderFactory();
        configurationProvider = configurationProviderFactory();

        workspaceFoldersProvider.findFiles.mockResolvedValue([URI.file(activeSolution)]);

        tracker = new ActiveSolutionTrackerImpl(
            commandsProvider,
            fileWatcherProvider,
            workspaceFoldersProvider,
            workspaceFsProvider,
            configurationProvider,
            0,
        );

        await tracker.activate(context as unknown as vscode.ExtensionContext);
        await waitForEvent(tracker.onDidChangeActiveSolution);

        changeListener = jest.fn();
        tracker.onActiveSolutionFilesChanged(changeListener);
    });

    afterEach(async () => {
        for (const { dispose } of context.subscriptions) {
            await dispose();
        }
    });

    it('registers a file watcher on activation', () => {
        expect(fileWatcherProvider.watchFiles).toHaveBeenCalledWith(solutionFileWatchPattern, expect.any(Object), expect.anything());
        expect(fileWatcherProvider.watchFiles).toHaveBeenCalledWith(dbgconfFileWatchPattern, expect.any(Object), expect.anything());
    });

    it('fires onActiveSolutionFilesChanged when the csolution file is modified', async () => {
        fileWatcherProvider.mockFireEvent(solutionFileWatchPattern, activeSolution, 'change');

        expect(changeListener).toHaveBeenCalledTimes(1);
        expect(changeListener).toHaveBeenCalledWith(activeSolution);
    });

    it('fires onActiveSolutionFilesChanged when a cproject file is modified outside the active solution directory', async () => {
        const projectFile = path.join(__dirname, 'external-project', 'My.cproject.yml');
        fileWatcherProvider.mockFireEvent(solutionFileWatchPattern, projectFile, 'change');

        expect(changeListener).toHaveBeenCalledTimes(1);
        expect(changeListener).toHaveBeenCalledWith(projectFile);
    });

    it('fires onActiveSolutionFilesChanged when a cgen.yml file is modified in the active solution directory', async () => {
        const packFile = path.join(solutionRoot, 'My.cgen.yml');
        fileWatcherProvider.mockFireEvent(solutionFileWatchPattern, packFile, 'change');

        expect(changeListener).toHaveBeenCalledTimes(1);
        expect(changeListener).toHaveBeenCalledWith(packFile);
    });

    it('fires onActiveSolutionFilesChanged when a dbgconf file is modified', async () => {
        const dbgconfFile = path.join(solutionRoot, 'DebugConfig', 'My.dbgconf');
        fileWatcherProvider.mockFireEvent(dbgconfFileWatchPattern, dbgconfFile, 'change');

        expect(changeListener).toHaveBeenCalledTimes(1);
        expect(changeListener).toHaveBeenCalledWith(dbgconfFile);
    });

    it('fires onActiveSolutionFilesChanged when a dbgconf file in .cmsis is modified', async () => {
        const dbgconfFile = path.join(solutionRoot, '.cmsis', 'My.dbgconf');
        fileWatcherProvider.mockFireEvent(dbgconfFileWatchPattern, dbgconfFile, 'change');

        expect(changeListener).toHaveBeenCalledTimes(1);
        expect(changeListener).toHaveBeenCalledWith(dbgconfFile);
    });

    it('fires onActiveSolutionFilesChanged when an inactive csolution file is modified', async () => {
        const inactiveSolution = path.join(__dirname, 'another-solution', 'NotMy.csolution.yaml');
        fileWatcherProvider.mockFireEvent(solutionFileWatchPattern, inactiveSolution, 'change');

        expect(changeListener).toHaveBeenCalledTimes(1);
        expect(changeListener).toHaveBeenCalledWith(inactiveSolution);
    });
});
