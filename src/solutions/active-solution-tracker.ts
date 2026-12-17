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
import * as path from 'path';
import debounce from 'lodash.debounce';
import { CommandsProvider } from '../vscode-api/commands-provider';
import { FileWatcherProvider } from '../vscode-api/file-watcher-provider';
import { WorkspaceFoldersProvider } from '../vscode-api/workspace-folders-provider';
import { isUri } from '../util';
import { WorkspaceFsProvider } from '../vscode-api/workspace-fs-provider';
import { SOLUTION_SUFFIX } from './constants';
import { ConfigurationProvider } from '../vscode-api/configuration-provider';
import { stripTwoExtensions } from '@open-cmsis-pack/cmsis-common/string-utils';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';
import { CmsisSettingsJsonFile } from '../global/cmsis-settings-json-file';
import { YamlFile } from '@open-cmsis-pack/cmsis-common/yaml-file';

export const COMMAND_OPEN_SOLUTION = `${manifest.PACKAGE_NAME}.openSolution`;
export const COMMAND_ACTIVATE_SOLUTION = `${manifest.PACKAGE_NAME}.activateSolution`;
export const COMMAND_DEACTIVATE_SOLUTION = `${manifest.PACKAGE_NAME}.deactivateSolution`;
export const COMMAND_GET_SOLUTION_FILE = `${manifest.PACKAGE_NAME}.getSolutionFile`;
export const COMMAND_GET_SOLUTION_NAME = `${manifest.PACKAGE_NAME}.getSolutionName`;
export const COMMAND_GET_SOLUTION_DIR = `${manifest.PACKAGE_NAME}.getSolutionDir`;
/** @deprecated */
export const COMMAND_GET_SOLUTION_PATH = `${manifest.PACKAGE_NAME}.getSolutionPath`;

// this pattern covers csolution, project, layer and global generator files
export const solutionFileWatchPattern =
    '**/{cdefault,*.csolution,*.cproject,*.clayer,*.cgen}.{yaml,yml}';

export const dbgconfFileWatchPattern = '**/*.dbgconf';

interface SolutionDetails {
    displayName: string;
    path: string;
}

/**
 * Tracks the solution chosen as active by the user. Note: this might not match
 * the solution currently loaded in Core Tools if unsaved changes prevent switching.
 */
export interface ActiveSolutionTracker {

    /**
     * Event fired when the active solution changes, with the file path of the new solution.
     */
    readonly onDidChangeActiveSolution: vscode.Event<void>;

    /**
     * Event fired when a watched solution-related file changes.
     */
    readonly onActiveSolutionFilesChanged: vscode.Event<string>;

    /**
     * Get or set the absolute file path of the current active solution's csolution.yml.
     * Undefined if no solution is active.
     */
    activeSolution: string | undefined;

    /** Completes when startup discovery has selected the initial active solution, if any. */
    readonly initialDiscovery: Promise<void>;

    activate(context: vscode.ExtensionContext): Promise<void>;
}

type SolutionState = 'active' | 'inactive' | 'none';

export class ActiveSolutionTrackerImpl implements ActiveSolutionTracker {
    public static readonly GLOB_PATTERN = '**/*.csolution.{yaml,yml}';
    public static readonly HIDDEN_DIRECTORIES_GLOB = '**/.*/**';

    public static readonly ACTIVE_SOLUTION_KEY = 'activeSolution';
    public static readonly ACTIVE_SOLUTION_STATE_KEY = 'activeSolutionState';
    public static readonly ACTIVE_SOLUTION_STATE = `${manifest.PACKAGE_NAME}.${ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_STATE_KEY}`;
    public static readonly ACTIVE_SOLUTION = `${manifest.PACKAGE_NAME}.${ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_KEY}`;

    private readonly changeActiveSolutionEmitter = new vscode.EventEmitter<void>();
    public readonly onDidChangeActiveSolution = this.changeActiveSolutionEmitter.event;

    private readonly debouncedRefresh;
    private readonly activeSolutionFilesChangedEmitter = new vscode.EventEmitter<string>();
    public readonly onActiveSolutionFilesChanged = this.activeSolutionFilesChangedEmitter.event;

    private _activeSolution: string | undefined;
    private _solutions: string[] = [];
    private workspaceState: vscode.Memento | undefined;
    private solutionChangePending = false;
    private _initialDiscovery = Promise.resolve();

    public get initialDiscovery(): Promise<void> {
        return this._initialDiscovery;
    }

    public constructor(
        protected readonly commandsProvider: CommandsProvider,
        protected readonly fileWatcherProvider: FileWatcherProvider,
        protected readonly workspaceFoldersProvider: WorkspaceFoldersProvider,
        protected readonly workspaceFsProvider: WorkspaceFsProvider,
        protected readonly configurationProvider: ConfigurationProvider,
        protected readonly debounceMillis = 1000,
    ) {
        this.debouncedRefresh = debounce(this.refresh, this.debounceMillis);
    }

    public async activate(
        context: vscode.ExtensionContext,
        confirmSolutionChange?: (currentPath: string) => Promise<boolean>,
    ): Promise<void> {
        this.workspaceState = context.workspaceState;

        context.subscriptions.push(
            // No need to listen to change events here: this class just maintains a list of csolution files,
            // it doesn't care about their contents. Renames come through as a delete and create event.
            this.fileWatcherProvider.watchFiles(ActiveSolutionTrackerImpl.GLOB_PATTERN, {
                onCreate: this.debouncedRefresh,
            }, this),
            // VS Code already watches the workspace folders recursively, so this doesn't have an adverse performance impact
            this.fileWatcherProvider.watchFiles('**/*', {
                onDelete: this.handleFileDeleted,
            }, this),
            this.activeSolutionFilesChangedEmitter,
            this.fileWatcherProvider.watchFiles(solutionFileWatchPattern, {
                onChange: this.handleActiveSolutionFileChange,
                onCreate: this.handleActiveSolutionFileChange,
            }, this),
            this.fileWatcherProvider.watchFiles(dbgconfFileWatchPattern, {
                onChange: this.handleActiveSolutionFileChange,
            }, this),
            this.commandsProvider.registerCommand(COMMAND_OPEN_SOLUTION, input => this.handleActivateSolution(input, confirmSolutionChange), this),
            this.commandsProvider.registerCommand(COMMAND_ACTIVATE_SOLUTION, input => this.handleActivateSolution(input, confirmSolutionChange), this),
            this.commandsProvider.registerCommand(COMMAND_DEACTIVATE_SOLUTION, () => this.changeSolution(undefined, confirmSolutionChange), this),
            this.commandsProvider.registerCommand(COMMAND_GET_SOLUTION_FILE, this.handleGetSolutionFile, this),
            this.commandsProvider.registerCommand(COMMAND_GET_SOLUTION_NAME, this.handleGetSolutionName, this),
            this.commandsProvider.registerCommand(COMMAND_GET_SOLUTION_DIR, this.handleGetSolutionDir, this),
            this.commandsProvider.registerCommand(COMMAND_GET_SOLUTION_PATH, this.handleGetSolutionFile, this),
            this.workspaceFoldersProvider.onDidChangeWorkspaceFolders(this.debouncedRefresh, this),
            this.changeActiveSolutionEmitter,
        );

        this.configurationProvider.onChangeConfiguration(this.debouncedRefresh.bind(this), manifest.CONFIG_EXCLUDE);

        // Discover the active solution as soon as all extension listeners are registered.
        this._initialDiscovery = Promise.resolve(context.extension.activate()).then(() => {
            this.debouncedRefresh.cancel();
            return this.refresh();
        }).catch(error => {
            console.error('Failed to discover the initial CMSIS solution:', error);
        });
    }

    private handleFileDeleted(fsPath: string) {
        const normalisedFsPath = path.resolve(fsPath);

        const deletionAffectsSolution = this._solutions.some(solutionPath => {
            const normalisedSolutionPath = path.resolve(solutionPath);
            return normalisedSolutionPath.startsWith(normalisedFsPath);
        });

        if (deletionAffectsSolution) {
            this.debouncedRefresh();
        }
    }

    private async getSolutionPaths(): Promise<string[]> {
        const workspaceFolders = this.workspaceFoldersProvider.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            return [];
        }

        const excludeGlob = this.getExcludeGlob();
        const searches = workspaceFolders.map(async folder => {
            try {
                return await this.workspaceFoldersProvider.findFiles(
                    new vscode.RelativePattern(folder, ActiveSolutionTrackerImpl.GLOB_PATTERN),
                    excludeGlob,
                );
            } catch (error) {
                console.warn(`Failed to search for solutions in '${folder.uri.fsPath}':`, error);
                return [];
            }
        });
        const solutionPaths = (await Promise.all(searches))
            .flatMap(uris => uris.map(uri => uri.fsPath));

        return [...new Set(solutionPaths)].sort();
    }

    private async getConfiguredDefaultSolution(solutions: string[]): Promise<string | undefined> {
        for (const workspaceFolder of this.workspaceFoldersProvider.workspaceFolders ?? []) {
            const cmsisJsonPath = path.join(workspaceFolder.uri.fsPath, '.vscode', 'cmsis.json');
            const cmsisJson = new CmsisSettingsJsonFile(cmsisJsonPath);
            if (!cmsisJson.exists() || await cmsisJson.load() === ETextFileResult.Error) {
                continue;
            }

            const activeSolution = cmsisJson.get('activeSolution');
            if (typeof activeSolution === 'string' && activeSolution.trim()) {
                const solutionPath = path.resolve(path.dirname(cmsisJsonPath), activeSolution);
                if (solutions.includes(solutionPath)
                    && this.workspaceFoldersProvider.getWorkspaceFolder(solutionPath)?.uri.fsPath === workspaceFolder.uri.fsPath) {
                    return solutionPath;
                }
            }
        }
        return undefined;
    }

    /**
     * Reload list of available solutions, check active solution is still present.
     */
    private async refresh() {
        const solutions = await this.getSolutionPaths();
        const configuredDefaultSolution = await this.getConfiguredDefaultSolution(solutions);
        this._solutions = solutions;

        const previous = this._activeSolution || this.workspaceState?.get<string>(ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_KEY);
        const previousState = this.workspaceState?.get<SolutionState>(ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_STATE_KEY);

        if (previous && this._solutions.includes(previous)) {
            this.activeSolution = previous;
        } else if (previousState === undefined || previousState === 'active') {
            const defaultSolution = configuredDefaultSolution && this._solutions.includes(configuredDefaultSolution)
                ? configuredDefaultSolution
                : this._solutions.find(s => path.dirname(s) === this.workspaceFoldersProvider.getWorkspaceFolder(s)?.uri?.fsPath);
            this.activeSolution = defaultSolution;
        } else {
            this.activeSolution = undefined;
        }
    }

    public get solutions(): string[] {
        return this._solutions;
    }

    public get activeSolution(): string | undefined {
        return this._activeSolution;
    }

    protected set activeSolutionState(state: SolutionState) {
        const newState: SolutionState = this._solutions?.length > 0 ? state : 'none';
        this.commandsProvider.executeCommand('setContext', ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_STATE, newState);
        this.workspaceState?.update(ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_STATE_KEY, newState);
    }

    public set activeSolution(newPath: string | undefined) {
        // Only update if the new path exists
        if (!newPath || this._solutions.includes(newPath)) {
            const previousActiveSolution = this._activeSolution;
            this._activeSolution = newPath;
            this.workspaceState?.update(ActiveSolutionTrackerImpl.ACTIVE_SOLUTION_KEY, newPath);
            const activeSolutionContext = newPath ? { [newPath]: true } : {};
            this.commandsProvider.executeCommand('setContext', ActiveSolutionTrackerImpl.ACTIVE_SOLUTION, activeSolutionContext);

            // Only fire the change event if the active solution is different
            if (previousActiveSolution !== newPath) {
                this.changeActiveSolutionEmitter.fire();
            }
            this.activeSolutionState = newPath ? 'active' : 'inactive';
        }
    }

    private getSolutionDetails(solutionPath: string): SolutionDetails {
        const relativePath = this.workspaceFoldersProvider.asRelativePath(solutionPath);
        const displayName = stripTwoExtensions(relativePath);
        return { displayName, path: solutionPath };
    }

    private async handleActivateSolution(
        inputSolution: unknown,
        confirmSolutionChange?: (currentPath: string) => Promise<boolean>,
    ): Promise<boolean> {
        const newSolution = await this.readSolutionPathFromCommandInput(inputSolution) ?? await this.promptUserToSelectSolution();
        return !!newSolution && this.changeSolution(newSolution, confirmSolutionChange);
    }

    private async changeSolution(
        nextPath: string | undefined,
        confirmSolutionChange?: (currentPath: string) => Promise<boolean>,
    ): Promise<boolean> {
        const currentPath = this.activeSolution;
        if (currentPath === nextPath) {
            return true;
        }
        if (this.solutionChangePending) {
            return false;
        }
        this.solutionChangePending = true;
        try {
            if (currentPath && confirmSolutionChange && !await confirmSolutionChange(currentPath)) {
                return false;
            }
            if (this.activeSolution !== currentPath) {
                return false;
            }
            this.activeSolution = nextPath;
            return this.activeSolution === nextPath;
        } catch (error) {
            void vscode.window.showErrorMessage(`Could not change the active solution: ${error}`);
            return false;
        } finally {
            this.solutionChangePending = false;
        }
    }

    // Using unknown here rather than Uri | string because VS Code can call the command handler with objects other than URIs on Windows
    private async readSolutionPathFromCommandInput(inputSolution: unknown): Promise<string | undefined> {
        let inputSolutionPath: string | undefined;
        if (typeof inputSolution === 'string') {
            inputSolutionPath = inputSolution;
        } else if (isUri(inputSolution)) {
            inputSolutionPath = inputSolution.fsPath;
        }
        if (!inputSolutionPath) {
            return;
        }
        const inputFsPath = await this.getCsolutionFile(inputSolutionPath);

        // A request can arrive before the debounced activation path triggers refresh.
        // Update the cached solutions list immediately
        // to prevent activation of default solution
        if (this._solutions.length === 0) {
            this._solutions = await this.getSolutionPaths();
        }
        return this._solutions.includes(inputFsPath) ? inputFsPath : undefined;
    }

    private async getCsolutionFile(inputSolutionPath: string): Promise<string> {
        if (inputSolutionPath.endsWith(SOLUTION_SUFFIX) || inputSolutionPath.endsWith('.csolution.yaml')) {
            return inputSolutionPath;
        }
        const files = await this.workspaceFsProvider.readDirectory(inputSolutionPath);
        const csolutionFiles = files.filter(f => f[1] === 'file' && (f[0].endsWith('.csolution.yml') || f[0].endsWith('.csolution.yaml')));
        const csolutionFileName = csolutionFiles[0][0];
        return path.join(inputSolutionPath, csolutionFileName);
    }

    private async getSolutionQuickPickItem(solutionPath: string): Promise<vscode.QuickPickItem & { path: string }> {
        const file = new YamlFile(solutionPath);
        await file.load();
        const content = file.content as { solution?: { description?: unknown } } | undefined;
        const description = content?.solution?.description;
        return {
            label: this.getSolutionDetails(solutionPath).displayName,
            detail: typeof description === 'string' && description.trim() ? description : undefined,
            path: solutionPath,
        };
    }

    private async promptUserToSelectSolution(): Promise<string | undefined> {
        const solutions = this._solutions;
        const items = await Promise.all(solutions.map(this.getSolutionQuickPickItem, this));
        const result = await vscode.window.showQuickPick(items, { placeHolder: 'Select a solution' });
        return result?.path;
    }

    private async handleGetSolutionFile(): Promise<string | undefined> {
        return this._activeSolution;
    }

    private async handleGetSolutionName(): Promise<string | undefined> {
        return this._activeSolution
            ? stripTwoExtensions(path.basename(this._activeSolution))
            : undefined;
    }

    private async handleGetSolutionDir(): Promise<string | undefined> {
        return this._activeSolution
            ? path.dirname(this._activeSolution)
            : undefined;
    }

    private getExcludeGlob(): string {
        const configuredExcludeRaw = this.configurationProvider.getConfigVariable<string>(manifest.CONFIG_EXCLUDE)?.trim();
        if (!configuredExcludeRaw) {
            return ActiveSolutionTrackerImpl.HIDDEN_DIRECTORIES_GLOB;
        }

        const configuredExclude = configuredExcludeRaw.startsWith('{') && configuredExcludeRaw.endsWith('}')
            ? configuredExcludeRaw.slice(1, -1).trim()
            : configuredExcludeRaw;

        return `{${ActiveSolutionTrackerImpl.HIDDEN_DIRECTORIES_GLOB},${configuredExclude}}`;
    }

    private handleActiveSolutionFileChange(changedPath: string): void {
        this.activeSolutionFilesChangedEmitter.fire(changedPath);
    }
}
