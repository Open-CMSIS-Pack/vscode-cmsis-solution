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

import * as vscode from 'vscode';
import * as manifest from '../manifest';
import { CommandsProvider } from '../vscode-api/commands-provider';
import { ActiveSolutionTracker } from './active-solution-tracker';
import { CSolution } from './csolution';
import { UPDATE_DEBUG_TASKS_COMMAND_ID } from '../debug/debug-launch-provider';
import { Severity } from './constants';
import { SolutionEventHub, ConvertResultData, CbuildResultData } from './solution-event-hub';
import { ExtensionApiProvider } from '../vscode-api/extension-api-provider';
import { EnvironmentManagerApiV1 } from '@arm-software/vscode-environment-manager';
import { debounce } from 'lodash';
import { SolutionRpcData } from './solution-rpc-data';
import { EnvironmentManager } from '../desktop/env-manager';
import { pathsEqual } from '../utils/path-utils';
import path from 'path';
import { ToolsEnvironment } from './tools-environment';
import { DocManager } from '../doc-manager/doc-manager';

const solutionDirtyContextKey = `${manifest.PACKAGE_NAME}.solutionDirty`;
const refreshDirtyCommandId = `${manifest.PACKAGE_NAME}.refreshDirty`;
/** Ceiling for deferring the initial convert until tool activation settles (covers cold toolchain downloads). */
const TOOL_ACTIVATION_SETTLE_CEILING_MS = 600_000;

export interface SolutionLoadState {
    solutionPath?: string;
    activated?: boolean;  // solution is activated (loaded and converted at least once)
    loaded?: boolean;     // solution.yml + project.yml files loaded
    converted?: boolean;  // conversion executed and cbuild*.yml files are loaded.
    dirty?: boolean;      // build information needs refreshing
};

export const solutionLoadStatesEqual = (a: SolutionLoadState, b: SolutionLoadState): boolean => {
    return a.solutionPath === b.solutionPath
        && a.loaded === b.loaded
        && a.converted === b.converted
        && a.dirty === b.dirty
        && a.activated === b.activated;
};

export const isAutoRefreshOnFileChangeEnabled = (): boolean => vscode.workspace.getConfiguration(manifest.CONFIG_ROOT)
    .get<boolean>(manifest.CONFIG_AUTO_REFRESH_ON_FILE_CHANGE, true);

export interface SolutionLoadStateChangeEvent {
    previousState: SolutionLoadState;
    newState: SolutionLoadState;
}

/**
 * Main interface to data about the current solution.
 */
export interface SolutionManager {

    readonly loadState: SolutionLoadState;

    readonly getCsolution: () => CSolution | undefined;

    readonly getRpcData: () => SolutionRpcData | undefined;

    readonly getDocManager: () => DocManager;

    readonly onDidChangeLoadState: vscode.Event<SolutionLoadStateChangeEvent>;

    readonly onDidSetupCompleted: vscode.Event<[Severity, boolean]>;

    readonly onUpdatedCompileCommands: vscode.Event<void>;

    readonly workspaceFolder: vscode.Uri | undefined;

    // triggers reload of solution
    refresh(): Promise<void>;

    markDirty(): void;
}

export class SolutionManagerImpl implements SolutionManager {
    private readonly loadStateChangeEmitter = new vscode.EventEmitter<SolutionLoadStateChangeEvent>();
    public readonly onDidChangeLoadState = this.loadStateChangeEmitter.event;

    private readonly setupCompletedEmitter = new vscode.EventEmitter<[Severity, boolean]>();
    public readonly onDidSetupCompleted = this.setupCompletedEmitter.event;

    private readonly updatedCompileCommandsEmitter = new vscode.EventEmitter<void>();
    public readonly onUpdatedCompileCommands = this.updatedCompileCommandsEmitter.event;

    private readonly debouncedHandleEnvironmentChange = debounce(this.handleEnvironmentChange.bind(this), 500);
    private readonly debouncedRefreshOnFileChange = debounce((solutionPath: string) => {
        if (this.loadState.solutionPath === solutionPath && this.loadState.loaded && isAutoRefreshOnFileChangeEnabled()) {
            void this.refresh();
        }
    }, 100);
    private _loadState: Readonly<SolutionLoadState> = { solutionPath: undefined };
    private csolution?: CSolution;
    private loadingSolution = false;
    private restartRpcOnConvert = false;

    constructor(
        private readonly activeSolutionTracker: ActiveSolutionTracker,
        private readonly eventHub: SolutionEventHub,
        private readonly rpcData: SolutionRpcData,
        private readonly commandsProvider: CommandsProvider,
        environmentManagerApiProvider: ExtensionApiProvider<Pick<EnvironmentManagerApiV1,
            'onDidActivate' | 'onDidFailActivation' | 'getActiveTools' | 'isActivating'>>,
        private readonly environmentManager: EnvironmentManager,
        private readonly docManager: DocManager,
        private readonly toolsEnvironment = new ToolsEnvironment(environmentManager, environmentManagerApiProvider),
    ) { }

    public async activate(context: vscode.ExtensionContext): Promise<void> {
        this.publishSolutionDirty(false);
        context.subscriptions.push(
            this.activeSolutionTracker.onDidChangeActiveSolution(this.handleChangeActiveSolution, this),
            this.activeSolutionTracker.onActiveSolutionFilesChanged(this.handleActiveSolutionFilesChanged, this),
            this.eventHub.onDidConvertCompleted(this.handleSolutionConvertCompleted, this),
            this.eventHub.onDidCbuildCompleted(this.handleCbuildCompleted, this),
            this.eventHub.onDidLoadPacks(({ reason }) => {
                if (reason === 'reload') {
                    this.markDirty();
                }
            }),
            this.commandsProvider.registerCommand(manifest.REFRESH_COMMAND_ID, this.refresh, this),
            this.commandsProvider.registerCommand(manifest.REFRESH_SOLUTION_COMMAND_ID, this.refresh, this),
            this.commandsProvider.registerCommand(refreshDirtyCommandId, this.refresh, this),
            this.environmentManager.onDidChangeEnvVars(() => {
                this.debouncedHandleEnvironmentChange();
            }, undefined, context.subscriptions),
            this.loadStateChangeEmitter,
            this.setupCompletedEmitter,
            this.updatedCompileCommandsEmitter,
        );
    }

    public getCsolution(): CSolution | undefined {
        return this.csolution;
    }

    public getRpcData(): SolutionRpcData | undefined {
        return this.rpcData;
    }

    public getDocManager(): DocManager {
        return this.docManager;
    }

    public get loadState(): SolutionLoadState {
        return this._loadState;
    }

    public get workspaceFolder() {
        const solutionPath = this.csolution?.solutionPath ?? '';
        return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(solutionPath))?.uri;
    }

    private isSolutionActivated(): boolean {
        return !!this.loadState.solutionPath && this.loadState.activated === true;
    }

    /** Owning workspace folder of a solution; its own directory outside every folder. */
    private static owningFolderOf(solutionPath: string | undefined): vscode.Uri | undefined {
        if (!solutionPath) {
            return undefined;
        }
        return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(solutionPath))?.uri
            ?? vscode.Uri.file(path.dirname(solutionPath));
    }

    private handleEnvironmentChange(): void {
        if (!this.loadState.solutionPath) {
            return;
        }
        this.restartRpcOnConvert = true;
        if (this.isSolutionActivated()) {
            // An environment change is not a file change: re-convert regardless of
            // the auto-refresh-on-file-change setting.
            void this.refresh();
        }
        // Before the first conversion completes, the pending activation-sequenced
        // convert consumes restartRpcOnConvert instead.
    }


    private async handleChangeActiveSolution(): Promise<void> {
        const solutionPath = this.activeSolutionTracker.activeSolution;
        this.debouncedHandleEnvironmentChange.cancel();
        this.debouncedRefreshOnFileChange.cancel();
        this.csolution = undefined; // clear data model
        this.restartRpcOnConvert = false;
        const documentsLoaded = this.docManager.setActiveSolution(solutionPath).catch(error => {
            console.error(`Failed to load the document inventory for '${solutionPath}'.`, error);
        });

        // Rebind folder-scoped environment sources only when opening a solution.
        // When closing (solutionPath = undefined), skip the scope change to avoid
        // triggering cascading environment updates.
        if (solutionPath) {
            await this.environmentManager.setActiveScope(SolutionManagerImpl.owningFolderOf(solutionPath));
        }
        await documentsLoaded;
        if (this.activeSolutionTracker.activeSolution !== solutionPath) {
            return;
        }

        // Create new state object
        const newState: SolutionLoadState = {
            solutionPath: solutionPath
        };

        if (solutionPath) {
            this.setLoadState(newState, false);
            if (await this.loadSolution(true)) { // first load, read RPC data for fast update of the views
                // trigger solution convert without RTE update
                this.requestConvert(false, false, true);
            }
        } else {
            this.setLoadState(newState, true);
        }
    }

    /**
     * Check if the owning folder has vcpkg configuration.
     * Used to determine whether to wait for tool activation.
     */
    private async owningFolderHasVcpkgConfig(solutionPath: string): Promise<boolean> {
        const owningFolder = SolutionManagerImpl.owningFolderOf(solutionPath);
        if (!owningFolder) {
            return false;
        }

        try {
            const files = await vscode.workspace.fs.readDirectory(owningFolder);
            return files.some(([name]) => name === 'vcpkg-configuration.json');
        } catch {
            // If folder doesn't exist or can't be read, assume no vcpkg config
            return false;
        }
    }

    public markDirty(): void {
        if (!this.loadState.solutionPath || !this.loadState.loaded) {
            return;
        }
        if (!isAutoRefreshOnFileChangeEnabled() && !this.loadState.dirty) {
            this.setLoadState({ ...this.loadState, dirty: true }, true);
        }
    }

    private handleActiveSolutionFilesChanged(changedPath: string): void {
        const isSolutionYmlFile = this.csolution?.getSolutionYmlFiles()
            .some(solutionFile => pathsEqual(solutionFile, changedPath));
        const isUsedDbgconfFile = changedPath.toLowerCase().endsWith('.dbgconf')
            && this.csolution?.getUsedDbgconfFiles().some(dbgconfFile => pathsEqual(dbgconfFile, changedPath));
        if (isSolutionYmlFile || isUsedDbgconfFile) {
            this.markDirty();
            const solutionPath = this.loadState.solutionPath;
            if (solutionPath && isAutoRefreshOnFileChangeEnabled()) {
                this.debouncedRefreshOnFileChange(solutionPath);
            }
        }
    }

    private async reloadActiveSolutionFiles(): Promise<void> {
        if (!this.loadState.solutionPath) {
            return;
        }
        if (await this.loadSolution(false)) { // no update RTE before convert
            await this.requestConvert(true, false, false);
        }
    }

    public async refresh() {
        await this.reloadActiveSolutionFiles();
    }

    private async requestConvert(updateRte?: boolean, restartRpc?: boolean, lockAbort?: boolean) {
        if (!this.csolution || !this.csolution.solutionPath) {
            return;
        }
        const solutionPath = this.csolution.solutionPath;

        // Emit so subscribers (e.g. webviews) can show a 'Converting solution...' busy
        // state, covering the activation wait below as well.
        this.setLoadState({ ...this.loadState, converted: false }, true);

        // First cbuild runs after activation: defer the conversion until workspace tool
        // activation settles, so toolchain registration variables are available.
        // Only wait if the owning folder has vcpkg configuration; skip for folders without it.
        if (await this.owningFolderHasVcpkgConfig(solutionPath)) {
            console.log('Waiting for Arm Tools activation before converting:', solutionPath);
            await this.environmentManager.waitForToolActivation(TOOL_ACTIVATION_SETTLE_CEILING_MS);
        }
        // Consume a pending environment change now so this convert restarts the RPC
        // daemon when it was launched before activation settled.
        this.debouncedHandleEnvironmentChange.flush();
        if (this.loadState.solutionPath !== solutionPath || this.csolution?.solutionPath !== solutionPath) {
            // superseded by a solution switch during the wait
            return;
        }

        // check if updateRte is forced
        updateRte = await this.hasForceUpdateRte() || updateRte;
        restartRpc = restartRpc || this.restartRpcOnConvert;
        this.restartRpcOnConvert = false;

        void this.toolsEnvironment.captureAndQueueWrite(solutionPath).catch(error => {
            console.error(`Failed to queue tools environment write for '${solutionPath}'`, error);
        });
        this.eventHub.fireConvertRequest({
            solutionPath,
            targetSet: this.csolution.getActiveTargetSetName(),
            updateRte: updateRte,
            restartRpc: restartRpc,
            lockAbort: lockAbort,
        });
    }

    private async updateRpcData() {
        if (this.csolution) {
            await this.rpcData.update(this.csolution);
        }
    }

    private async loadSolution(updateRpcData: boolean): Promise<boolean> {
        if (this.loadingSolution || !this.loadState.solutionPath) {
            return false;
        }
        try {
            this.loadingSolution = true;
            this.csolution = new CSolution();
            await this.csolution.load(this.loadState.solutionPath);

            // Publish the disk-loaded state first: views render cached build files
            // while the RPC enrichment below may still wait for tool activation.
            const newState: SolutionLoadState = {
                ...this.loadState,
                loaded: true
            };
            this.setLoadState(newState, true);

            // update RPC data if requested
            if (updateRpcData) {
                await this.updateRpcData();
                const device = this.rpcData.device;
                if (this.loadState === newState && (device?.ADI || device?.npu?.length)) {
                    this.setLoadState(newState, true);
                }
            }
            return true;
        } catch (error) {
            console.error(`Failed to load ${this.loadState.solutionPath}`, error);
            return false;
        } finally {
            this.loadingSolution = false;
        }
    }

    private async handleSolutionConvertCompleted(data: ConvertResultData) {
        if (!this.csolution) {
            return;
        }
        await this.loadSolutionBuildFiles();
        await this.updateRpcData(); // refresh RPC data against the current build files
        await this.updateDocs();
        const prepareDebugTasks = data.severity !== 'error' && !data.detection;
        if (prepareDebugTasks) {
            try {
                await this.commandsProvider.executeCommandIfRegistered(UPDATE_DEBUG_TASKS_COMMAND_ID);
            } catch (error) {
                console.error('Failed to update debug tasks:', error);
            }
        }
        const newState: SolutionLoadState = {
            ...this.loadState,
            activated: true,
            converted: true,
            dirty: false,
        };
        // Always emit so subscribers are notified when conversion completes
        this.setLoadState(newState, true);
        this.setupCompletedEmitter.fire([data.severity, data.detection]);

        if (prepareDebugTasks) {
            // spawn cbuild setup asynchronously (fire-and-forget)
            // cbuild completion will be signaled via onDidCbuildCompleted event
            void this.eventHub.requestCbuildSetup();
        }
    }

    private async updateDocs(): Promise<void> {
        for (const cbuildYml of this.csolution?.cbuildYmlRoot.values() ?? []) {
            const cbuild = cbuildYml.getChildItem();
            if (cbuild) {
                try {
                    await this.docManager.addBooks(cbuild);
                } catch (error) {
                    console.error('Failed to update the document inventory:', error);
                }
            }
        }
    }

    private handleCbuildCompleted(data: CbuildResultData): void {
        if (this.csolution) {
            // Cbuild setup completed: signal compile-commands update for ClangdManager
            this.updatedCompileCommandsEmitter.fire();
            // update statusbar in case of errors
            // note: we can only get here if convert succeeded
            if (data.severity === 'error' || data.severity === 'warning') {
                this.setupCompletedEmitter.fire([data.severity, false]);
            }
        }
    }

    public async loadSolutionBuildFiles() {
        if (this.csolution) {
            await this.csolution.loadBuildFiles();
        }
    }

    private setLoadState(newState: SolutionLoadState, emit: boolean) {
        const previousState: SolutionLoadState = { ...this.loadState, };
        this._loadState = newState;
        if (!!previousState.dirty !== !!newState.dirty) {
            this.publishSolutionDirty(!!newState.dirty);
        }
        if (emit) {
            this.loadStateChangeEmitter.fire({ previousState, newState });
        }
    }

    private publishSolutionDirty(dirty: boolean): void {
        this.commandsProvider.executeCommand('setContext', solutionDirtyContextKey, dirty);
    }

    private async hasForceUpdateRte(): Promise<boolean> {
        const cmsisJson = this.getCsolution()?.cmsisJsonFile;
        if (cmsisJson) {
            const forceUpdateRte = await cmsisJson.getAndDelete('force-update-rte');
            return forceUpdateRte === true;
        }
        return false;
    }
}
