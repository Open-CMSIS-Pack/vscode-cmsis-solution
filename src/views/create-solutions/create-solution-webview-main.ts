/**
 * Copyright 2020-2026 Arm Limited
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

import * as path from 'path';
import * as vscode from 'vscode';
import { DataManager } from '../../data-manager/data-manager';
import * as manifest from '../../manifest';
import { SolutionCreator } from '../../solutions/solution-creator';
import { SolutionEventHub } from '../../solutions/solution-event-hub';
import { SolutionManager } from '../../solutions/solution-manager';
import { CommandsProvider } from '../../vscode-api/commands-provider';
import { ConfigurationProvider } from '../../vscode-api/configuration-provider';
import { MessageProvider } from '../../vscode-api/message-provider';
import { WorkspaceFoldersProvider } from '../../vscode-api/workspace-folders-provider';
import { WebviewManager, WebviewManagerOptions } from '../webview-manager';
import { CreateSolutionController } from './create-solution-controller';
import { CreateSolutionData } from './create-solution-data';
import * as Messages from './messages';

export const CREATE_SOLUTION_WEBVIEW_OPTIONS: Readonly<WebviewManagerOptions> =
  {
      title: 'Create Solution',
      scriptPath: path.join('dist', 'views', 'createSolution.js'),
      viewType: 'cmsis.createSolution',
      commandId: `${manifest.PACKAGE_NAME}.createSolution`,
      iconName: {
          dark: 'cmsis-icn.svg',
          light: 'cmsis-icn-light.svg',
      },
  };

export class CreateSolutionWebviewMain {
    private readonly webviewManager: WebviewManager<Messages.IncomingMessage, Messages.OutgoingMessage>;
    private readonly controller: CreateSolutionController;
    private readonly dataModel: CreateSolutionData;

    constructor(
        context: vscode.ExtensionContext,
        solutionCreator: SolutionCreator,
        dataManager: DataManager,
        private readonly messageProvider: MessageProvider,
        private readonly commandsProvider: CommandsProvider,
        workspaceFoldersProvider: WorkspaceFoldersProvider,
        private readonly solutionManager: Pick<SolutionManager, 'getCsolution' | 'loadState' | 'onDidChangeLoadState'>,
        private readonly eventHub: Pick<SolutionEventHub, 'onDidLoadPacks'>,
        private readonly configuration: ConfigurationProvider,
        webviewManager?: WebviewManager<Messages.IncomingMessage, Messages.OutgoingMessage>,
        controller?: CreateSolutionController,
        dataModel?: CreateSolutionData,
    ) {
        this.webviewManager = webviewManager ?? new WebviewManager(
            context,
            CREATE_SOLUTION_WEBVIEW_OPTIONS,
            commandsProvider,
        );
        this.dataModel = dataModel ?? new CreateSolutionData(
            context,
            this.webviewManager.asWebviewUri.bind(this.webviewManager),
            dataManager,
            () => {
                if (solutionManager.loadState.loaded) {
                    const solution = solutionManager.getCsolution();
                    const target = solution?.getActiveTargetTypeWrap();
                    return {
                        board: target?.board || solution?.getCbuildValue('board'),
                        device: target?.device || solution?.getCbuildValue('device'),
                    };
                }
                return undefined;
            },
            () => configuration.getConfigVariableOrDefault(manifest.CONFIG_USE_TARGET_HISTORY, true),
            () => configuration.getConfigVariableOrDefault(manifest.CONFIG_TARGET_HISTORY_LIMIT, manifest.DEFAULT_TARGET_HISTORY_LIMIT),
        );
        this.controller = controller ?? new CreateSolutionController(
            this.dataModel,
            solutionCreator,
            messageProvider,
            commandsProvider,
            workspaceFoldersProvider,
        );
    }

    public async activate(context: vscode.ExtensionContext): Promise<void> {
        context.subscriptions.push(
            this.commandsProvider.registerCommand(manifest.CLEAR_TARGET_HISTORY_COMMAND_ID, this.clearTargetHistory, this),
            this.webviewManager.onDidReceiveMessage(this.handleMessage, this),
            this.webviewManager.onDidDispose(this.dataModel.reset, this.dataModel),
            this.eventHub.onDidLoadPacks(() => this.refreshHardware(false)),
            this.solutionManager.onDidChangeLoadState(({ previousState, newState }) => {
                if (newState.loaded && (!previousState.loaded || previousState.solutionPath !== newState.solutionPath)) {
                    this.refreshHardware(true);
                }
            }),
        );
        this.configuration.onChangeConfiguration(() => {
            void this.webviewManager.sendMessage({ type: 'REFRESH_HARDWARE_HISTORY' });
        }, manifest.CONFIG_USE_TARGET_HISTORY);
        this.configuration.onChangeConfiguration(() => {
            void this.trimTargetHistory();
            void this.webviewManager.sendMessage({ type: 'REFRESH_HARDWARE_HISTORY' });
        }, manifest.CONFIG_TARGET_HISTORY_LIMIT);
        await this.trimTargetHistory();
        await this.webviewManager.activate(context);
    }

    private async trimTargetHistory(): Promise<void> {
        try {
            await this.dataModel.trimHardwareHistory();
        } catch (error) {
            this.messageProvider.showErrorMessage(`Failed to limit target history: ${error}`);
        }
    }

    private async clearTargetHistory(): Promise<void> {
        try {
            await this.dataModel.clearHardwareHistory();
            await this.webviewManager.sendMessage({ type: 'REFRESH_HARDWARE_HISTORY' });
        } catch (error) {
            this.messageProvider.showErrorMessage(`Failed to clear target history: ${error}`);
        }
    }

    private refreshHardware(resetSelection: boolean): void {
        if (this.webviewManager.isPanelActive) {
            this.dataModel.resetHardware();
            void this.webviewManager.sendMessage({ type: 'REFRESH_HARDWARE', resetSelection });
        }
    }

    private async handleMessage(message: Messages.OutgoingMessage): Promise<void> {
        if (message.type === 'WEBVIEW_CLOSE') {
            this.webviewManager.disposePanel();
            return;
        }

        const responses = await this.controller.handleRequest(message);
        for (const response of responses) {
            await this.webviewManager.sendMessage(response);
        }
    }
}
