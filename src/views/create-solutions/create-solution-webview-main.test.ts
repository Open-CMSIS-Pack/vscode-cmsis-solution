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
import * as path from 'path';
import * as vscode from 'vscode';
import type { ExtensionContext, WorkspaceFolder } from 'vscode';
import { CreateSolutionWebviewMain } from './create-solution-webview-main';
import { WebviewManager } from '../webview-manager';
import * as Messages from './messages';
import { URI } from 'vscode-uri';
import { waitTimeout } from '../../__test__/test-waits';
import { MockMessageProvider, messageProviderFactory } from '../../vscode-api/message-provider.factories';
import { MockCommandsProvider, commandsProviderFactory } from '../../vscode-api/commands-provider.factories';
import { MockWorkspaceFoldersProvider, workspaceFoldersProviderFactory } from '../../vscode-api/workspace-folders-provider.factories';
import { newProjectFactory } from './cmsis-solution-types.factories';
import { SolutionCreator } from '../../solutions/solution-creator';
import { boardDataFactory, dataManagerFactory, MockDataManager } from '../../data-manager/data-manager.factories';
import { DataSet } from '../../data-manager/dataset';
import { pathsEqual } from '../../utils/path-utils';
import { CreateSolutionData } from './create-solution-data';
import { CreateSolutionController } from './create-solution-controller';
import { SolutionEventHub } from '../../solutions/solution-event-hub';
import { SolutionLoadStateChangeEvent } from '../../solutions/solution-manager';
import { vscodeMomentoFactory } from '../../vscode-api/memento.factories';
import { configurationProviderFactory, MockConfigurationProvider } from '../../vscode-api/configuration-provider.factories';

jest.mock('fs', () => ({
    existsSync: jest.fn(),
    mkdir: jest.fn(),
    copyFile: jest.fn(),
    openSync: jest.fn(),
    closeSync: jest.fn(),
    rmdirSync: jest.fn(),
    unlinkSync: jest.fn(),
    constants: {
        O_CREAT: 0,
        O_EXCL: 0,
        O_RDWR: 0,
    },
}));

const WORKSPACE_ROOT_URI = URI.file(path.join(__dirname, 'local'));
const EXTENSION_URI = URI.file(path.join(__dirname, 'extension'));

const mockShowTextDocument = vscode.window.showTextDocument as jest.Mock;

describe('CreateSolutionWebviewMain', () => {
    const requestId = 'request-id';
    const solutionName = 'TEST_SOLUTION';
    const solutionLocation = __dirname;
    const solutionFolder = solutionName;

    const targetTypes = [{ type: 'some-type' }];
    const compiler = 'TEST_COMPILER';

    let webviewManager: {
        onDidReceiveMessage: vscode.Event<Messages.OutgoingMessage>;
        onDidDispose: vscode.Event<void>;
        isPanelActive: boolean;
        activate: jest.Mock;
        sendMessage: jest.Mock;
        asWebviewUri: (uri: URI) => string;
    };

    let receiveMessageEmitter: vscode.EventEmitter<Messages.OutgoingMessage>;
    let solutionLoadEmitter: vscode.EventEmitter<SolutionLoadStateChangeEvent>;
    let eventHub: SolutionEventHub;
    let webviewMain: CreateSolutionWebviewMain;
    let configuration: MockConfigurationProvider;
    let dataModel: CreateSolutionData;
    let messageProvider: MockMessageProvider;
    let workspaceFoldersProvider: MockWorkspaceFoldersProvider;
    let dataManager: MockDataManager;
    let commandsProvider: MockCommandsProvider;
    let mockOpenDialog: jest.Mock;
    let mockSolutionCreator: jest.Mocked<SolutionCreator>;
    let findSolutionFiles: jest.Mock;

    beforeEach(async () => {
        workspaceFoldersProvider = workspaceFoldersProviderFactory();
        (vscode.workspace as unknown as { workspaceFolders: WorkspaceFolder[] }).workspaceFolders = [{ uri: WORKSPACE_ROOT_URI } as WorkspaceFolder];

        receiveMessageEmitter = new vscode.EventEmitter();
        solutionLoadEmitter = new vscode.EventEmitter();
        eventHub = new SolutionEventHub();

        webviewManager = {
            onDidReceiveMessage: receiveMessageEmitter.event,
            onDidDispose: new vscode.EventEmitter<void>().event,
            isPanelActive: true,
            activate: jest.fn(),
            sendMessage: jest.fn(),
            asWebviewUri: () => 'test-webview-uri',
        };

        messageProvider = messageProviderFactory();
        dataManager = dataManagerFactory();
        commandsProvider = commandsProviderFactory();
        mockOpenDialog = vscode.window.showOpenDialog as jest.Mock;
        findSolutionFiles = jest.fn().mockReturnValue([]);

        mockSolutionCreator = { createSolution: jest.fn() };

        const extensionContext = { extensionUri: EXTENSION_URI, globalState: vscodeMomentoFactory() } as unknown as ExtensionContext;
        configuration = configurationProviderFactory({});
        dataModel = new CreateSolutionData(
            extensionContext,
            webviewManager.asWebviewUri,
            dataManager,
            undefined,
            () => configuration.getConfigVariableOrDefault('useTargetHistory', true),
            () => configuration.getConfigVariableOrDefault('targetHistoryLimit', 10),
        );
        const controller = new CreateSolutionController(
            dataModel,
            mockSolutionCreator,
            messageProvider,
            commandsProvider,
            workspaceFoldersProvider,
            findSolutionFiles,
            mockOpenDialog,
        );
        webviewMain = new CreateSolutionWebviewMain(
            extensionContext,
            mockSolutionCreator,
            dataManager,
            messageProvider,
            commandsProvider,
            workspaceFoldersProvider,
            { getCsolution: () => undefined, loadState: {}, onDidChangeLoadState: solutionLoadEmitter.event },
            eventHub,
            configuration,
            webviewManager as unknown as WebviewManager<Messages.IncomingMessage, Messages.OutgoingMessage>,
            controller,
            dataModel,
        );

        await webviewMain.activate({ subscriptions: [] } as unknown as ExtensionContext);

        mockShowTextDocument.mockResolvedValue(undefined);
        messageProvider.showInformationMessage.mockResolvedValue(undefined);
    });

    it('forwards a NEW_SOLUTION request to the solution creator', async () => {
        const projects = [newProjectFactory()];
        receiveMessageEmitter.fire({ type: 'NEW_SOLUTION', requestId, solutionName, projects, gitInit: false, targetTypes, solutionLocation, solutionFolder, packs: [], compiler });

        await waitTimeout();

        expect(mockSolutionCreator.createSolution).toHaveBeenCalledWith({
            solutionName,
            projects,
            targetTypes: [{ type: 'some-type', board: undefined, device: undefined }],
            packs: [],
            gitInit: false,
            solutionLocation,
            solutionFolder,
            compiler,
            showOpenDialog: undefined,
            draftProject: undefined,
        });
    });

    it('sends an error event if creation fails', async () => {
        const errorMessage = 'it blew up 💣';
        mockSolutionCreator.createSolution.mockRejectedValue(new Error(errorMessage));

        const projects = [newProjectFactory()];
        receiveMessageEmitter.fire({ type: 'NEW_SOLUTION', requestId, solutionName, projects, gitInit: false, targetTypes: targetTypes, solutionLocation: '', solutionFolder, packs: [], compiler });

        await waitTimeout();

        expect(messageProvider.showErrorMessage).toHaveBeenCalledWith(`Failed to create solution: ${errorMessage}`);
        expect(webviewManager.sendMessage).toHaveBeenCalledWith({
            type: 'REQUEST_FAILED',
            requestType: 'NEW_SOLUTION',
            requestId,
            errorMessage: `Failed to create solution: ${errorMessage}`,
        });
        expect(webviewManager.sendMessage).not.toHaveBeenCalledWith({
            type: 'REQUEST_SUCCESSFUL',
            requestType: 'NEW_SOLUTION',
            requestId,
        });
    });

    it('waits for forwarded model calls before acknowledging the request', async () => {
        let resolveTargetData!: (value: Awaited<ReturnType<CreateSolutionData['getTargets']>>) => void;
        const targetDataPending = new Promise<Awaited<ReturnType<CreateSolutionData['getTargets']>>>(resolve => {
            resolveTargetData = resolve;
        });
        const getTargets = jest.spyOn(CreateSolutionData.prototype, 'getTargets').mockReturnValue(targetDataPending);

        receiveMessageEmitter.fire({ type: 'DATA_GET_TARGETS', requestId });
        await waitTimeout();

        expect(getTargets).toHaveBeenCalledTimes(1);
        expect(webviewManager.sendMessage).not.toHaveBeenCalledWith({
            type: 'REQUEST_SUCCESSFUL',
            requestType: 'DATA_GET_TARGETS',
            requestId,
        });

        resolveTargetData({ data: { boards: [], devices: [] }, errors: [] });
        await waitTimeout();

        expect(webviewManager.sendMessage).toHaveBeenCalledWith({
            type: 'REQUEST_SUCCESSFUL',
            requestType: 'DATA_GET_TARGETS',
            requestId,
        });
        getTargets.mockRestore();
    });

    it('handles the OPEN_FILE_PICKER message', async () => {
        messageProvider.showInformationMessage.mockResolvedValue({
            title: 'Open',
            isCloseAffordance: false,
        });

        const filePath = path.join(__dirname, 'test', 'path');
        const fileUri = URI.file(filePath);

        mockOpenDialog.mockResolvedValue([fileUri]);

        receiveMessageEmitter.fire({ type: 'OPEN_FILE_PICKER', requestId });

        await waitTimeout();

        const output = pathsEqual(webviewManager.sendMessage.mock.calls[0][0].data.path, filePath);
        expect(output).toBe(true);
    });

    it('sets the default solution location to be the parent directory ', async () => {
        workspaceFoldersProvider.workspaceFolders = [
            { name: 'my-folder-1', index: 0, uri: URI.file(path.join('path', 'to', 'my', 'my-folder-1')) },
            { name: 'my-folder-2', index: 1, uri: URI.file(path.join('path', 'to', 'my', 'my-folder-2')) },
        ];

        receiveMessageEmitter.fire({ type: 'DATA_GET_DEFAULT_LOCATION', requestId });

        await waitTimeout();

        const currentLocation = workspaceFoldersProvider.workspaceFolders[0].uri.fsPath;
        const defaultLocation = path.dirname(currentLocation);
        expect(webviewManager.sendMessage).toHaveBeenCalledWith({ type: 'SOLUTION_LOCATION', requestId, data: { path: defaultLocation } });
    });

    it('uses the connected board as the default when there is no saved hardware', async () => {
        const board = boardDataFactory({ name: 'Connected board' });
        dataManager.getAllBoards.mockResolvedValue(new DataSet([board]));
        dataManager.getAllDevices.mockResolvedValue(new DataSet([]));
        commandsProvider.executeCommandIfRegistered.mockImplementation(command => {
            if (command === 'device-manager.getBuildTargetName') {
                return Promise.resolve(board.name);
            } else {
                return Promise.resolve();
            }
        });
        receiveMessageEmitter.fire({ type: 'DATA_GET_HARDWARE_DEFAULTS', requestId });

        await waitTimeout();

        expect(webviewManager.sendMessage).toHaveBeenCalledWith({
            type: 'HARDWARE_DEFAULTS',
            requestId,
            data: { board: expect.objectContaining({ key: board.id.key }) },
        });
    });

    it('refreshes the open panel and trims saved history when the limit is lowered', async () => {
        const board = { boardKey: 'Board', deviceKey: 'Mounted' };
        const device = { deviceKey: 'Standalone' };
        await dataModel.saveHardwareSelection(device);
        await dataModel.saveHardwareSelection(board);

        await configuration.setConfigVariable('targetHistoryLimit', 1);
        expect(webviewManager.sendMessage).toHaveBeenCalledWith({ type: 'REFRESH_HARDWARE_HISTORY' });
        await configuration.setConfigVariable('targetHistoryLimit', 10);

        expect(await dataModel.getHardwareHistory()).toEqual([board]);
    });

    it.each([
        { historyEnabled: true, panelOpen: true },
        { historyEnabled: false, panelOpen: false },
    ])('clears saved history with historyEnabled=$historyEnabled and panelOpen=$panelOpen', async ({ historyEnabled, panelOpen }) => {
        webviewManager.isPanelActive = panelOpen;
        await configuration.setConfigVariable('targetHistoryLimit', 3);
        await dataModel.saveHardwareSelection({ boardKey: 'Board', deviceKey: 'Mounted' });
        await dataModel.saveHardwareSelection({ deviceKey: 'Standalone' });
        await configuration.setConfigVariable('useTargetHistory', historyEnabled);
        expect(webviewManager.sendMessage).toHaveBeenCalledWith({ type: 'REFRESH_HARDWARE_HISTORY' });
        webviewManager.sendMessage.mockClear();

        await commandsProvider.mockRunRegistered('cmsis-csolution.clearTargetHistory');
        expect(webviewManager.sendMessage).toHaveBeenCalledWith({ type: 'REFRESH_HARDWARE_HISTORY' });
        expect(messageProvider.showInformationMessage).not.toHaveBeenCalled();
        expect(configuration.getConfigVariable('useTargetHistory')).toBe(historyEnabled);
        expect(configuration.getConfigVariable('targetHistoryLimit')).toBe(3);
        await configuration.setConfigVariable('useTargetHistory', true);
        expect(await dataModel.getHardwareHistory()).toEqual([]);
    });

    it('refreshes the open panel on pack completion and when a solution becomes loaded', async () => {
        dataManager.getAllBoards.mockResolvedValue(new DataSet([]));
        dataManager.getAllDevices.mockResolvedValue(new DataSet([]));
        receiveMessageEmitter.fire({ type: 'DATA_GET_TARGETS', requestId });
        await waitTimeout();
        expect(dataManager.getAllBoards).toHaveBeenCalledTimes(1);

        eventHub.firePacksLoaded({ reason: 'load' });
        eventHub.firePacksLoaded({ reason: 'reload' });
        const solutionPath = 'demo.csolution.yml';
        solutionLoadEmitter.fire({ previousState: { solutionPath }, newState: { solutionPath, loaded: true } });
        expect(webviewManager.sendMessage.mock.calls.slice(-3)).toEqual([
            [{ type: 'REFRESH_HARDWARE', resetSelection: false }],
            [{ type: 'REFRESH_HARDWARE', resetSelection: false }],
            [{ type: 'REFRESH_HARDWARE', resetSelection: true }],
        ]);

        receiveMessageEmitter.fire({ type: 'DATA_GET_TARGETS', requestId: 'refreshed' });
        await waitTimeout();
        expect(dataManager.getAllBoards).toHaveBeenCalledTimes(2);
        expect(dataManager.getAllDevices).toHaveBeenCalledTimes(2);
    });
});
