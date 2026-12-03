/**
 * Copyright 2024-2026 Arm Limited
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

import path, { dirname } from 'path';
import * as vscode from 'vscode';
import { ExtensionContext } from 'vscode';
import { URI } from 'vscode-uri';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';
import * as manifest from '../../manifest';
import { SolutionLoadStateChangeEvent, SolutionManager } from '../../solutions/solution-manager';
import { backToForwardSlashes, pathsEqual } from '../../utils/path-utils';
import { CommandsProvider } from '../../vscode-api/commands-provider';
import { ConfigurationProvider } from '../../vscode-api/configuration-provider';
import { WebviewManager, WebviewManagerOptions } from '../webview-manager';
import { ManageSolutionController } from './manage-solution-controller';
import { IncomingMessage, OutgoingMessage } from './messages';
import { SolutionData } from './view/state/manage-solution-state';
import { initialState } from './view/state/reducer';
import debounce from 'lodash.debounce';
import { CsolutionService } from '../../json-rpc/csolution-rpc-client';
import { isDeepStrictEqual } from 'util';
import { OpenCommand } from '../solution-outline/commands/open-command';
import { FileSelectorOptionsType } from './types';
import { IOpenFileExternal } from '../../open-file-external-if';

export const MANAGE_SOLUTION_WEBVIEW_OPTIONS: Readonly<WebviewManagerOptions> = {
    title: 'Manage Solution',
    scriptPath: path.join('dist', 'views', 'manageSolution.js'),
    viewType: 'cmsis.manageSolution',
    commandId: undefined,
    iconName: {
        dark: 'gear-dark.svg',
        light: 'gear-light.svg',
    },
    enableSerializer: false,
};


export class ManageSolutionWebviewMain {
    private readonly webviewManager: WebviewManager<IncomingMessage, OutgoingMessage>;

    private readonly onEdit?: (label: string, before: SolutionData, after: SolutionData) => void;

    protected _controller?: ManageSolutionController;
    private wasDirty: boolean = false;
    private documentUri?: vscode.Uri;

    private readonly absolutePath = (inputPath: string, baseDir: string) =>
        path.isAbsolute(inputPath) ? inputPath : path.resolve(baseDir, inputPath);

    constructor(
        context: ExtensionContext,
        protected readonly solutionManager: SolutionManager, // solutionManager is only used for didChange events. Other calls to csolution must be done using the csolution getter/setter
        private readonly commandsProvider: CommandsProvider,
        private readonly openFileExternal: IOpenFileExternal,
        private readonly configurationProvider: ConfigurationProvider,
        private readonly csolutionService: CsolutionService,
        onEdit?: (label: string, before: SolutionData, after: SolutionData) => void,
        webviewManager?: WebviewManager<IncomingMessage, OutgoingMessage>,
    ) {
        this.webviewManager = webviewManager || new WebviewManager(context, MANAGE_SOLUTION_WEBVIEW_OPTIONS, commandsProvider);
        this.onEdit = onEdit;
        context.subscriptions.push(
            this.webviewManager.onDidCreate(() => {
                debounce(() => this.setBusyState(!this.solutionManager.loadState.solutionPath), 500)();
            }),
            this.solutionManager.onDidChangeLoadState(this.handleSolutionLoadChange, this),
        );

        this.configurationProvider.onChangeConfiguration(() => {
            if (this._controller) {
                this._controller.customDebugAdapterDefaults = this.configurationProvider.getConfigVariableOrDefault('debug-adapters', {});
                this._controller.csolutionService = this.csolutionService;
            }
        }, 'debug-adapters');
    }

    private async handleSolutionLoadChange(e: SolutionLoadStateChangeEvent): Promise<void> {
        const { solutionPath: newPath, converted: newConverted, loaded: newLoaded, activated: newActivated } = e.newState;
        const { solutionPath: prevPath, converted: prevConverted, loaded: prevLoaded, activated: prevActivated } = e.previousState;

        if (!this.webviewManager.isPanelActive) {
            return;
        }

        if (newPath && this.documentUri && !pathsEqual(newPath, this.documentUri.fsPath)) {
            return;
        }

        if (newPath === prevPath && !newConverted && newConverted !== prevConverted) {
            return;
        }

        this.setBusyState(true);

        let csolutionChanged = false;
        let defaultsUpdated = false;
        if (newPath !== prevPath) {
            if (newPath) {
                csolutionChanged = true;
            } else if (prevPath) {
                await this.clearContext();
                this.webviewManager.disposePanel();
                this.setBusyState(false);
                return;
            }
        } else if (newConverted !== prevConverted) {
            this.controller.updateDefaults(await this.solutionManager.getCsolution()?.getDefaultTargetConfiguration());
            defaultsUpdated = true;
        } else if (newActivated !== prevActivated) {
            csolutionChanged = true;
        } else if (newLoaded !== prevLoaded) {
            csolutionChanged = true;
        }

        const externalFilesChanged = csolutionChanged || defaultsUpdated ? false : this.controller.hasExternalFileChanges();

        if (csolutionChanged || externalFilesChanged) {
            const result = await this.loadSolution();
            if (result === ETextFileResult.Error || result === ETextFileResult.NotExists) {
                this.setBusyState(false);
                return;
            }
        }

        const activeTargetTypeUpdated = !defaultsUpdated && await this.controller.ensureActiveTargetTypeName();

        if (csolutionChanged || externalFilesChanged || activeTargetTypeUpdated || defaultsUpdated) {
            await this.sendContextDataFromControllerState();
        }

        this.setBusyState(false);
    }

    private get isDirty(): boolean {
        return (
            this.controller?.cmsisJsonFile.isModified()
            || this.controller?.csolutionYml.isModified()
            || false);
    }

    get controller() {
        if (!this._controller) {
            this._controller = this.createController();
        }
        return this._controller;
    }

    protected createController(): ManageSolutionController {
        const controller = new ManageSolutionController();
        controller.customDebugAdapterDefaults = this.configurationProvider.getConfigVariableOrDefault('debug-adapters', {});
        controller.csolutionService = this.csolutionService;
        controller.experimentalFeatures = this.configurationProvider.getConfigVariableOrDefault(manifest.CONFIG_EXPERIMENTAL_FEATURES, false);
        return controller;
    }

    public async activate(context: ExtensionContext): Promise<void> {
        context.subscriptions.push(
            this.webviewManager.onDidReceiveMessage(this.handleMessage, this),
        );

        // get notified about updates on the value of autoDebugLaunch and update the UI
        this.configurationProvider.onChangeConfiguration(async () => {
            const autoUpdate = this.configurationProvider.getConfigVariableOrDefault(manifest.CONFIG_AUTO_DEBUG_LAUNCH, true);
            await this.webviewManager.sendMessage({ type: 'AUTO_UPDATE', data: autoUpdate });
        }, manifest.CONFIG_AUTO_DEBUG_LAUNCH);

        await this.webviewManager.activate(context);
    }

    private async setBusyState(busy: boolean): Promise<void> {
        await this.webviewManager.sendMessage({ type: 'IS_BUSY', data: busy });
    }

    private getSolutionDir(): string {
        return dirname(this.controller?.solutionPath ?? '');
    }

    public attachToPanel(panel: vscode.WebviewPanel, documentUri: vscode.Uri): void {
        this.documentUri = documentUri;
        this.webviewManager.attachPanel(panel);
    }

    public async applySnapshot(snapshot: SolutionData): Promise<void> {
        this.controller.solutionData = this.cloneSolutionData(snapshot);
        await this.broadcastState();
    }

    public getSolutionSnapshot(): SolutionData {
        return this.cloneSolutionData(this.controller.solutionData);
    }

    private cloneSolutionData(data: SolutionData): SolutionData {
        return structuredClone(data) as SolutionData;
    }

    private async withEdit(label: string, action: () => Promise<void>): Promise<void> {
        const before = this.cloneSolutionData(this.controller.solutionData);
        await action();
        const after = this.cloneSolutionData(this.controller.solutionData);
        if (this.onEdit && !isDeepStrictEqual(before, after)) {
            this.onEdit(label, before, after);
        }
        await this.calculateDirtyState();
    }

    private async broadcastState(): Promise<void> {
        await this.controller.refreshDebugAdapters();
        const debugAdapters = await this.controller.debugAdapters;
        const activeDebugger = this.controller.activeDebugger;

        await Promise.all([
            this.webviewManager.sendMessage({ type: 'DATA_CONTEXT_SELECTION', data: this.controller.solutionData }),
            this.webviewManager.sendMessage({ type: 'DEBUGGER', data: this.controller.activeDebuggerName }),
            this.webviewManager.sendMessage({ type: 'IS_DIRTY', data: this.isDirty }),
            this.webviewManager.sendMessage({ type: 'AUTO_UPDATE', data: this.configurationProvider.getConfigVariableOrDefault(manifest.CONFIG_AUTO_DEBUG_LAUNCH, true) }),
            this.webviewManager.sendMessage({ type: 'DEBUG_ADAPTERS', data: debugAdapters, sectionsInUse: activeDebugger?.sectionNames ?? [] }),
        ]);
    }

    private async openFile(filePath: string, openExternal?: boolean): Promise<void> {
        const solutionDir = this.getSolutionDir();
        const resolvedPath = (!path.isAbsolute(filePath) && solutionDir) && !filePath.match(/^http.:\/\//)
            ? path.join(solutionDir, filePath)
            : filePath;
        if (openExternal) {
            this.openFileExternal.openFile(resolvedPath);
        } else if (resolvedPath.endsWith('.csolution.yml')) {
            await this.commandsProvider.executeCommand(`${manifest.PACKAGE_NAME}.openManageSolutionTextEditor`, vscode.Uri.file(resolvedPath));
        } else {
            await this.commandsProvider.executeCommand('vscode.open', vscode.Uri.file(resolvedPath));
        }
    }

    private async handleMessage(message: OutgoingMessage): Promise<void> {
        switch (message.type) {
            case 'GET_CONTEXT_SELECTION_DATA':
                await this.sendContextData();
                break;
            case 'OPEN_FILE':
                await this.openFile(message.path, message.external);
                break;
            case 'SET_SELECTED_CONTEXTS':
                await this.setSelectedContexts(message.data);
                break;
            case 'SET_SELECTED_TARGET':
                await this.setSelectedTarget(message.target, message.set);
                break;
            case 'GET_DEBUG_ADAPTERS':
                await this.sendDebugAdapters();
                break;
            case 'SET_DEBUGGER':
                await this.setSelectedDebugger(message.name);
                break;
            case 'ADD_NEW_CONTEXT':
                // not implemented yet
                break;
            case 'ADD_NEW_PROJECT':
                await this.addNewProject();
                break;
            case 'ADD_NEW_IMAGE':
                await this.addNewImage();
                break;
            case 'UNLINK_IMAGE':
                await this.unlinkImage(message.image);
                break;
            case 'SET_START_PROCESSOR':
                await this.updateStartProcessor(message.value);
                break;
            case 'SAVE_CONTEXT_SELECTION':
                await this.commandsProvider.executeCommand('workbench.action.files.save');
                break;
            case 'OPEN_HELP':
                await this.commandsProvider.executeCommand(OpenCommand.openHelpCommandId, 'manage_settings.html#active-target');
                break;
            case 'SET_DEBUG_ADAPTER_PROPERTY':
                await this.updateDebuggerParameter(message.service, message.key, message.value, message.pname, message.subsection);
                break;
            case 'SELECT_FILE':
                await this.selectFileDialog(message.requestId, message.options);
                break;
            case 'SET_AUTO_UPDATE':
                await this.configurationProvider.setConfigVariable(manifest.CONFIG_AUTO_DEBUG_LAUNCH, message.value, undefined, true);
                await this.webviewManager.sendMessage({ type: 'AUTO_UPDATE', data: message.value });
                break;
            case 'TOGGLE_DEBUGGER':
                await this.toggleDebugger(message.value);
                break;
            case 'TOGGLE_DEBUG_ADAPTER_SECTION':
                await this.toggleDebugAdapterSection(message.section);
                break;
            case 'ADD_DEBUG_ADAPTER_SUBSECTION':
            case 'REMOVE_DEBUG_ADAPTER_SUBSECTION':
            case 'SET_DEBUG_ADAPTER_SUBSECTION_ENABLED':
                await this.updateDebugAdapterSubsection(message);
                break;
        }
    }

    private async setSelectedTarget(target: string, set: string | undefined): Promise<void> {
        await this.withEdit('SET_SELECTED_TARGET', async () => {
            if (this.controller.setActiveTargetSet(target, set || undefined)) {
                await this.sendContextData();
            }
        });
    };

    /** Toggles a static section and publishes the updated solution and descriptors. */
    private async toggleDebugAdapterSection(section: string): Promise<void> {
        await this.withEdit('TOGGLE_DEBUG_ADAPTER_SECTION', async () => {
            await this.controller.toggleDebugAdapterSection(section);
            await this.sendContextData();
        });
    }

    private async toggleDebugger(enabled: boolean): Promise<void> {
        await this.withEdit('TOGGLE_DEBUGGER', async () => {
            this.controller.enableDebugger(enabled);
            await this.sendContextData();
        });
    }

    /** Applies a subsection edit and publishes the updated descriptors through the normal undoable edit flow. */
    private async updateDebugAdapterSubsection(message: Extract<OutgoingMessage, {
        type: 'ADD_DEBUG_ADAPTER_SUBSECTION' | 'REMOVE_DEBUG_ADAPTER_SUBSECTION' | 'SET_DEBUG_ADAPTER_SUBSECTION_ENABLED';
    }>): Promise<void> {
        await this.withEdit(message.type, async () => {
            switch (message.type) {
                case 'ADD_DEBUG_ADAPTER_SUBSECTION':
                    this.controller.addDebugAdapterSubsection(message.section, message.subsection);
                    break;
                case 'REMOVE_DEBUG_ADAPTER_SUBSECTION':
                    this.controller.removeDebugAdapterSubsection(message.section, message.subsection);
                    break;
                case 'SET_DEBUG_ADAPTER_SUBSECTION_ENABLED':
                    this.controller.setDebugAdapterSubsectionEnabled(message.section, message.subsection, message.enabled);
                    break;
            }
            await this.sendContextData();
        });
    }

    /** Commits an adapter field, optionally addressing a processor or a dynamic subsection. */
    private async updateDebuggerParameter(service: string | undefined, param: string, value: string | number, pname?: string, subsection?: string[]) {
        await this.withEdit('UPDATE_DEBUGGER_PARAMETER', async () => {
            if (service && !subsection?.length && !this.controller.isDebuggerSectionEnabled(service)) {
                await this.controller.ensureDebugAdapterSection(service);
            }

            if (subsection) {
                this.controller.setDebuggerParameter(service, param, value.toString(), subsection, pname);
            } else if (!pname) {
                this.controller.setDebuggerParameter(service, param, value.toString());
            } else {
                await this.controller.setDebuggerParameterWithPname(service, pname, param, value.toString());
            }
            await this.sendContextData();
        });
    }

    private async updateStartProcessor(name: string) {
        await this.updateDebuggerParameter('', 'start-pname', name);
    }

    public async saveChanges(force: boolean = false): Promise<void> {
        if (!this.isDirty && !force) {
            return;
        }
        await this.setBusyState(true);
        try {
            const saved = await this.controller.saveSolution(this.solutionManager);
            if (saved) {
                this.wasDirty = false;
                await this.sendContextData();
            } else {
                throw new Error('Failed to save Manage Solution changes.');
            }
        } finally {
            await this.setBusyState(false);
        }
    }

    public async revertToDisk(): Promise<void> {
        this._controller = this.createController();
        this.wasDirty = false;
        await this.sendContextData();
    }

    private async setSelectedContexts(selectedContextState: SolutionData): Promise<void> {
        await this.withEdit('SET_SELECTED_CONTEXTS', async () => {
            this.controller.solutionData = selectedContextState;
            await this.sendContextData();
        });
    }

    /**
     * Loads csolution.ym file for editing
     * @returns true if solution file is successfully loaded
     */
    protected async loadSolution(): Promise<ETextFileResult> {
        const globalSolution = this.solutionManager.getCsolution(); // get global csolution
        if (globalSolution && this.documentUri && !pathsEqual(globalSolution.solutionPath, this.documentUri.fsPath)) {
            return ETextFileResult.NotExists;
        }
        if (this.controller.solutionPath !== globalSolution?.solutionPath) {
            this._controller = this.createController(); // todo: use clear instead
        }
        if (!globalSolution) { // no solution is loaded in workspace
            return ETextFileResult.NotExists;
        }
        const defaults = await globalSolution.getDefaultTargetConfiguration();

        return this.controller.loadSolution(globalSolution.solutionPath, defaults);
    }

    private async clearContext(): Promise<void> {
        this._controller = undefined;
        this.wasDirty = false;
        await Promise.all([
            this.webviewManager.sendMessage({ type: 'DATA_CONTEXT_SELECTION', data: initialState.solutionData }),
            this.webviewManager.sendMessage({ type: 'DEBUG_ADAPTERS', data: [], sectionsInUse: [] }),
            this.webviewManager.sendMessage({ type: 'DEBUGGER', data: '' }),
            this.webviewManager.sendMessage({ type: 'IS_DIRTY', data: false }),
            this.webviewManager.sendMessage({ type: 'AUTO_UPDATE', data: false }),
        ]);
    }

    public async sendContextData(): Promise<void> {
        const result = await this.loadSolution();
        if (result === ETextFileResult.Error || result === ETextFileResult.NotExists) {
            await this.setBusyState(false);
            return;
        }

        await this.sendContextDataFromControllerState();
    }

    private async sendContextDataFromControllerState(): Promise<void> {
        const controller = this.controller;
        await controller.getAvailableCoreNames();
        await Promise.all([
            this.sendDebugAdapters(),
            this.webviewManager.sendMessage({ type: 'DATA_CONTEXT_SELECTION', data: controller.solutionData }),
            this.webviewManager.sendMessage({ type: 'DEBUGGER', data: controller.activeDebuggerName }),
            this.webviewManager.sendMessage({ type: 'IS_DIRTY', data: this.isDirty }),
            this.webviewManager.sendMessage({ type: 'AUTO_UPDATE', data: this.configurationProvider.getConfigVariableOrDefault(manifest.CONFIG_AUTO_DEBUG_LAUNCH, true) }),
            this.setBusyState(false),
        ]);
    }

    private async sendDebugAdapters(): Promise<void> {
        await this.controller.refreshDebugAdapters();

        const debugAdaters = await this.controller.debugAdapters;
        const activeDebugger = this.controller.activeDebugger;
        return this.webviewManager.sendMessage({
            type: 'DEBUG_ADAPTERS',
            data: debugAdaters,
            sectionsInUse: activeDebugger?.sectionNames ?? []
        });
    }

    private async addNewProject(): Promise<void> {
        await vscode.window.showWarningMessage('Not implemented');
    };

    private async unlinkImage(image: string): Promise<void> {
        await this.withEdit('UNLINK_IMAGE', async () => {
            await this.setBusyState(true);
            try {
                this.controller.activeTargetSetWrap.getImage(image)?.remove();
                await this.sendContextData();
            } finally {
                await this.setBusyState(false);
            }
        });
    }

    private async selectFileDialog(requestId: string, options?: FileSelectorOptionsType): Promise<void> {
        const solutionDir = this.getSolutionDir();
        if (options?.defaultUri) {
            options.defaultUri = URI.file(this.absolutePath(options.defaultUri, solutionDir)).toString();
        }

        const localOptions: vscode.OpenDialogOptions = {
            canSelectMany: options?.canSelectMany || false,
            openLabel: options?.openLabel || 'Select File',
            title: options?.title || 'Select File',
            filters: options?.filters || { 'All Files': ['*'] },
            defaultUri: options?.defaultUri ? URI.parse(options.defaultUri) : URI.file(solutionDir),
        };

        const fileUri = await vscode.window.showOpenDialog(localOptions);

        if (fileUri && fileUri[0]) {
            const paths = fileUri.map(u =>
                backToForwardSlashes(options?.pathType === 'absolute'
                    ? u.fsPath
                    : path.relative(solutionDir, u.fsPath)
                )
            );

            await this.webviewManager.sendMessage({ type: 'FILE_SELECTED', data: paths, requestId });
        } else {
            await this.webviewManager.sendMessage({ type: 'FILE_SELECTED', data: [], requestId });
        }
    }

    private async addNewImage() {
        await this.withEdit('ADD_IMAGE', async () => {
            await this.setBusyState(true);
            try {
                const solutionDir = this.getSolutionDir();
                const options: vscode.OpenDialogOptions = {
                    canSelectMany: false,
                    openLabel: 'Select File',
                    filters: {
                        'All Files': ['*'],
                        'All Image Files': ['axf', 'elf', 'hex', 'bin'],
                        'Executable in ELF format': ['axf', 'elf'],
                        'Intel HEX file in HEX-386 format': ['hex'],
                        'Binary Image': ['bin'],
                    },
                    defaultUri: URI.file(solutionDir),
                };

                const fileUri = await vscode.window.showOpenDialog(options);
                if (fileUri?.[0]) {
                    const filePath = backToForwardSlashes(path.relative(solutionDir, fileUri[0].fsPath));
                    await this.controller.addImage(filePath);
                    await this.sendContextData();
                }
            } finally {
                await this.setBusyState(false);
            }
        });
    }

    private async setSelectedDebugger(name: string): Promise<void> {
        await this.withEdit('SET_DEBUGGER', async () => {
            this.controller.setSelectedDebugger(name);
            await this.sendContextData();
        });
    }

    private async calculateDirtyState(): Promise<void> {
        if (this.wasDirty !== this.isDirty) {
            await this.webviewManager.sendMessage({ type: 'IS_DIRTY', data: this.isDirty });
        }
        this.wasDirty = this.isDirty;
    };
}
