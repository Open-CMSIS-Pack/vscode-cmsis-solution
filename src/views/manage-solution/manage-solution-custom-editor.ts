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

import * as vscode from 'vscode';
import * as manifest from '../../manifest';
import { ManageSolutionWebviewMain } from './manage-solution-webview-main';
import { WebviewManager } from '../webview-manager';
import { MANAGE_SOLUTION_WEBVIEW_OPTIONS } from './manage-solution-webview-main';
import { IncomingMessage, OutgoingMessage } from './messages';
import { SolutionManager } from '../../solutions/solution-manager';
import { CommandsProvider } from '../../vscode-api/commands-provider';
import { ConfigurationProvider } from '../../vscode-api/configuration-provider';
import { CsolutionService } from '../../json-rpc/csolution-rpc-client';
import { SolutionData } from './view/state/manage-solution-state';
import { ActiveSolutionTracker } from '../../solutions/active-solution-tracker';
import { IOpenFileExternal } from '../../open-file-external-if';
import { FileOpenGroupOrchestrator, FileOpenGroupOrchestratorImpl } from '../file-open-group-orchestrator';
import { pathsEqual } from '../../utils/path-utils';

const inactiveSolutionMessage = 'Manage Solution is only available for the active solution. To switch solutions, use Open Solution in Workspace.';

type EditEntry = {
    label: string;
    before: SolutionData;
    after: SolutionData;
};

/**
 * Custom editor document for the manage solution editor. Holds the edit history and delegates undo/redo to the webview main instance.
 */
class ManageSolutionDocument implements vscode.CustomDocument {
    private readonly _onDidDispose = new vscode.EventEmitter<void>();

    public readonly onDidDispose = this._onDidDispose.event;

    private history: EditEntry[] = [];
    private historyIndex = -1;
    private backupSnapshot?: SolutionData;
    private webviewMain?: ManageSolutionWebviewMain;

    constructor(
        public readonly uri: vscode.Uri,
        private readonly onDidChangeContent: (event: vscode.CustomDocumentEditEvent<ManageSolutionDocument>) => void,
        backupSnapshot?: SolutionData,
    ) {
        this.backupSnapshot = backupSnapshot;
    }

    public consumeBackupSnapshot(): SolutionData | undefined {
        const snapshot = this.backupSnapshot;
        this.backupSnapshot = undefined;
        return snapshot;
    }

    public setWebviewMain(webviewMain: ManageSolutionWebviewMain): void {
        this.webviewMain = webviewMain;
    }

    public getWebviewMain(): ManageSolutionWebviewMain {
        if (!this.webviewMain) {
            throw new Error('ManageSolutionDocument webviewMain has not been initialized yet.');
        }
        return this.webviewMain;
    }

    public dispose(): void {
        this._onDidDispose.fire();
        this._onDidDispose.dispose();
    }

    public recordEdit(label: string, before: SolutionData, after: SolutionData): void {
        this.history = this.history.slice(0, this.historyIndex + 1);
        this.history.push({ label, before, after });
        this.historyIndex = this.history.length - 1;

        this.onDidChangeContent({
            document: this,
            label,
            undo: async () => {
                await this.getWebviewMain().applySnapshot(before);
                this.historyIndex = Math.max(-1, this.historyIndex - 1);
            },
            redo: async () => {
                await this.getWebviewMain().applySnapshot(after);
                this.historyIndex = Math.min(this.history.length - 1, this.historyIndex + 1);
            },
        });
    }

    public clearEditHistory(): void {
        this.history = [];
        this.historyIndex = -1;
    }
}

export class ManageSolutionCustomEditorProvider implements vscode.CustomEditorProvider<ManageSolutionDocument> {
    public static readonly viewType = 'cmsis.manageSolution';

    private readonly _onDidChangeCustomDocument = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<ManageSolutionDocument>>();
    public readonly onDidChangeCustomDocument = this._onDidChangeCustomDocument.event;

    private webviewManager?: WebviewManager<IncomingMessage, OutgoingMessage>;
    private webviewMain?: ManageSolutionWebviewMain;
    private activeDocument?: ManageSolutionDocument;
    private isWebviewMainActivated = false;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly solutionManager: SolutionManager,
        private readonly activeSolutionTracker: ActiveSolutionTracker,
        private readonly commandsProvider: CommandsProvider,
        private readonly configurationProvider: ConfigurationProvider,
        private readonly csolutionService: CsolutionService,
        private readonly openFileExternal: IOpenFileExternal,
    ) { }

    private getOrCreateWebviewMain(): ManageSolutionWebviewMain {
        if (!this.webviewManager) {
            this.webviewManager = new WebviewManager<IncomingMessage, OutgoingMessage>(
                this.context,
                { ...MANAGE_SOLUTION_WEBVIEW_OPTIONS, enableSerializer: false, commandId: undefined },
                this.commandsProvider,
            );
        }

        if (!this.webviewMain) {
            this.webviewMain = new ManageSolutionWebviewMain(
                this.context,
                this.solutionManager,
                this.commandsProvider,
                this.openFileExternal,
                this.configurationProvider,
                this.csolutionService,
                (label, before, after) => this.activeDocument?.recordEdit(label, before, after),
                this.webviewManager,
            );
        }

        return this.webviewMain;
    }

    public async openCustomDocument(
        uri: vscode.Uri,
        openContext: vscode.CustomDocumentOpenContext,
        cancellationToken: vscode.CancellationToken,
    ): Promise<ManageSolutionDocument> {
        // The webview main owns the controller and state and is created in resolveCustomEditor.
        // The document only stores history and (optionally) a restored snapshot until the panel is resolved.

        let backupSnapshot: SolutionData | undefined;
        const backupId = openContext.backupId;
        if (backupId && !cancellationToken.isCancellationRequested) {
            try {
                const backupUri = vscode.Uri.parse(backupId);
                const backupBytes = await vscode.workspace.fs.readFile(backupUri);
                if (!cancellationToken.isCancellationRequested) {
                    backupSnapshot = JSON.parse(new TextDecoder().decode(backupBytes)) as SolutionData;
                }
            } catch (error) {
                console.warn('Failed to restore manage solution backup snapshot:', error);
            }
        }

        return new ManageSolutionDocument(uri, e => this._onDidChangeCustomDocument.fire(e), backupSnapshot);
    }

    public async resolveCustomEditor(
        document: ManageSolutionDocument,
        webviewPanel: vscode.WebviewPanel,
        token: vscode.CancellationToken,
    ): Promise<void> {
        if (token.isCancellationRequested) {
            return;
        }

        // Let VS Code finish resolving the tab before startup discovery or a text fallback can change it.
        let disposed = false;
        const listener = webviewPanel.onDidDispose(() => { disposed = true; });
        void this.initializeEditor(document, webviewPanel, () => disposed || token.isCancellationRequested)
            .catch(error => {
                if (!disposed && !token.isCancellationRequested) {
                    webviewPanel.dispose();
                    void vscode.window.showErrorMessage(`Could not open Manage Solution: ${error}`);
                }
            })
            .finally(() => listener.dispose());
    }

    private async initializeEditor(
        document: ManageSolutionDocument,
        webviewPanel: vscode.WebviewPanel,
        isCancelled: () => boolean,
    ): Promise<void> {
        await this.activeSolutionTracker.initialDiscovery;
        if (isCancelled()) {
            return;
        }
        if (!pathsEqual(document.uri.fsPath, this.activeSolutionTracker.activeSolution)) {
            // Reopen Editor With and user editor associations can bypass the extension command.
            await this.commandsProvider.executeCommand('vscode.openWith', document.uri, 'default', {
                viewColumn: webviewPanel.viewColumn ?? vscode.ViewColumn.Active,
                preserveFocus: !webviewPanel.active,
                preview: false,
            });
            if (!isCancelled()) {
                webviewPanel.dispose();
            }
            void vscode.window.showWarningMessage(inactiveSolutionMessage);
            return;
        }
        // Reuse a long-lived webview main and attach it to the current panel.
        const webviewMain = this.getOrCreateWebviewMain();
        this.activeDocument = document;

        document.setWebviewMain(webviewMain);

        webviewPanel.webview.options = {
            enableScripts: true,
            enableCommandUris: true,
            localResourceRoots: [
                this.context.extensionUri,
                vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
                vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'views'),
            ],
        };

        webviewMain.attachToPanel(webviewPanel, document.uri);
        if (!this.isWebviewMainActivated) {
            await webviewMain.activate(this.context);
            this.isWebviewMainActivated = true;
        }
        if (isCancelled()) {
            return;
        }
        const backupSnapshot = document.consumeBackupSnapshot();
        if (backupSnapshot) {
            await webviewMain.applySnapshot(backupSnapshot);
        } else {
            await webviewMain.sendContextData();
        }
    }

    public async saveCustomDocument(document: ManageSolutionDocument, _cancellation: vscode.CancellationToken): Promise<void> {
        await document.getWebviewMain().saveChanges();
    }

    public async saveCustomDocumentAs(document: ManageSolutionDocument, targetResource: vscode.Uri, _cancellation: vscode.CancellationToken): Promise<void> {
        await this.saveCustomDocument(document, _cancellation);
        await vscode.workspace.fs.copy(document.uri, targetResource, { overwrite: true });
    }

    public async revertCustomDocument(document: ManageSolutionDocument, _cancellation: vscode.CancellationToken): Promise<void> {
        this.activeDocument = document;
        await document.getWebviewMain().revertToDisk();
        document.clearEditHistory();
    }

    public async backupCustomDocument(document: ManageSolutionDocument, context: vscode.CustomDocumentBackupContext, _cancellation: vscode.CancellationToken): Promise<vscode.CustomDocumentBackup> {
        const snapshot = document.getWebviewMain().getSolutionSnapshot();
        const data = new TextEncoder().encode(JSON.stringify(snapshot, undefined, 2));
        await vscode.workspace.fs.writeFile(context.destination, data);
        return {
            id: context.destination.toString(),
            delete: () => vscode.workspace.fs.delete(context.destination).then(() => { return; }),
        };
    }
}

export function registerManageSolutionCommand(
    commandsProvider: CommandsProvider,
    solutionManager: SolutionManager,
    activeSolutionTracker: ActiveSolutionTracker,
    configurationProvider: ConfigurationProvider,
    fileOpenGroupOrchestrator: FileOpenGroupOrchestrator = new FileOpenGroupOrchestratorImpl(),
) {
    type EditorMode = 'ui' | 'text';
    type SolutionEditor = {
        uri: vscode.Uri;
        mode: EditorMode;
    };
    type SolutionEditorSwitchState = {
        pending: Promise<void>;
        switches: number;
        preferredTab?: vscode.Tab;
    };
    type EditorLocation = {
        group?: vscode.TabGroup;
        viewColumn: vscode.ViewColumn;
        preserveFocus: boolean;
    };

    const editorSwitchStates = new Map<string, SolutionEditorSwitchState>();
    const closingTabs = new Set<vscode.Tab>();
    const hasSameUri = (left: vscode.Uri, right: vscode.Uri): boolean => left.toString() === right.toString();
    const isCsolutionUri = (uri: vscode.Uri): boolean => /\.csolution\.ya?ml$/.test(uri.fsPath);
    const canOpenUi = (uri: vscode.Uri): boolean => pathsEqual(uri.fsPath, activeSolutionTracker.activeSolution);

    const getSolutionEditor = (input: unknown): SolutionEditor | undefined => {
        if (input instanceof vscode.TabInputText && isCsolutionUri(input.uri)) {
            return { uri: input.uri, mode: 'text' };
        }
        if (input instanceof vscode.TabInputCustom && isCsolutionUri(input.uri)
            && input.viewType === ManageSolutionCustomEditorProvider.viewType) {
            return { uri: input.uri, mode: 'ui' };
        }
        return undefined;
    };

    const getTabs = (): readonly vscode.Tab[] => vscode.window.tabGroups?.all.flatMap(group => group.tabs) ?? [];
    let activeTabs = new Set(getTabs().filter(tab => tab.isActive));

    const isSingleEditorModeEnabled = (): boolean =>
        configurationProvider.getConfigVariableOrDefault<boolean>(manifest.CONFIG_MANAGE_SOLUTION_SINGLE_EDITOR, true);

    const getEditorSwitchState = (solutionUri: vscode.Uri): SolutionEditorSwitchState => {
        const key = solutionUri.toString();
        let switchState = editorSwitchStates.get(key);
        if (!switchState) {
            switchState = { pending: Promise.resolve(), switches: 0 };
            editorSwitchStates.set(key, switchState);
        }
        return switchState;
    };

    const enqueueEditorSwitch = (solutionUri: vscode.Uri, action: () => Promise<void>): Promise<void> => {
        const switchState = getEditorSwitchState(solutionUri);
        const pending = switchState.pending.then(action);
        // A rejected operation must not prevent the next switch for this solution.
        const settled = pending.catch(() => undefined);
        switchState.pending = settled;
        void settled.then(() => {
            if (switchState.pending === settled) {
                editorSwitchStates.delete(solutionUri.toString());
            }
        });
        return pending;
    };

    const getSolutionUri = (resource?: vscode.Uri): vscode.Uri | undefined => {
        if (resource && isCsolutionUri(resource)) {
            return resource;
        }

        const activeUri = vscode.window.activeTextEditor?.document?.uri;
        if (activeUri && isCsolutionUri(activeUri)) {
            return activeUri;
        }

        const csolution = solutionManager.getCsolution();
        if (csolution?.solutionPath) {
            return vscode.Uri.file(csolution.solutionPath);
        }

        return undefined;
    };

    const closeTabs = async (tabsToClose: vscode.Tab[]): Promise<boolean> => {
        if (tabsToClose.length === 0) {
            return true;
        }

        tabsToClose.forEach(tab => closingTabs.add(tab));
        try {
            return await vscode.window.tabGroups.close(tabsToClose, true);
        } finally {
            tabsToClose.forEach(tab => closingTabs.delete(tab));
        }
    };

    const closeOtherEditorModes = (solutionUri: vscode.Uri, desiredMode: EditorMode): Promise<boolean> =>
        closeTabs(isSingleEditorModeEnabled() ? getTabs().filter(tab => {
            const editor = getSolutionEditor(tab.input);
            return editor && hasSameUri(editor.uri, solutionUri) && editor.mode !== desiredMode;
        }) : []);

    const enforceSingleEditorModeForUri = (editor: SolutionEditor, preferredTab: vscode.Tab): Promise<void> => {
        const switchState = getEditorSwitchState(editor.uri);
        switchState.preferredTab = preferredTab;
        return enqueueEditorSwitch(editor.uri, async () => {
            // Native replacement can finish, or a newer switch can arrive, while this is queued.
            if (switchState.switches > 0 || switchState.preferredTab !== preferredTab || !getTabs().includes(preferredTab)
                || (editor.mode === 'ui' && !canOpenUi(editor.uri))) {
                return;
            }
            await closeOtherEditorModes(editor.uri, editor.mode);
        });
    };

    const watchTabChangesForSingleEditorMode = (): vscode.Disposable => {
        const tabGroups = vscode.window.tabGroups;
        if (!tabGroups || !('onDidChangeTabs' in tabGroups) || typeof tabGroups.onDidChangeTabs !== 'function') {
            return { dispose: () => { return; } };
        }

        return tabGroups.onDidChangeTabs((event: vscode.TabChangeEvent) => {
            const activatedTabs = event.closed.length === 0
                ? event.changed.filter(tab => tab.isActive && !activeTabs.has(tab))
                : [];
            activeTabs = new Set(getTabs().filter(tab => tab.isActive));
            if (!isSingleEditorModeEnabled()) {
                return;
            }

            const candidates = new Map<string, { editor: SolutionEditor; tab: vscode.Tab }>();
            for (const tab of [...activatedTabs, ...event.opened]) {
                const editor = getSolutionEditor(tab.input);
                if (editor && !closingTabs.has(tab) && !editorSwitchStates.get(editor.uri.toString())?.switches) {
                    candidates.set(editor.uri.toString(), { editor, tab });
                }
            }
            for (const { editor, tab } of candidates.values()) {
                void enforceSingleEditorModeForUri(editor, tab).catch(error => {
                    console.error('Failed to enforce Manage Solution editor mode:', error);
                });
            }
        });
    };

    const openEditor = async (desiredMode: EditorMode, resource?: vscode.Uri, viewColumn?: vscode.ViewColumn): Promise<void> => {
        const solutionUri = getSolutionUri(resource);
        if (!solutionUri) {
            void vscode.window.showWarningMessage('No active solution. Open a .csolution.yml first.');
            return;
        }
        if (desiredMode === 'ui' && !canOpenUi(solutionUri)) {
            void vscode.window.showWarningMessage(inactiveSolutionMessage);
            return;
        }

        const switchState = getEditorSwitchState(solutionUri);
        // Set before queueing so tab events cannot compete with an explicit switch.
        switchState.switches++;
        await enqueueEditorSwitch(solutionUri, async () => {
            try {
                if (desiredMode === 'ui' && !canOpenUi(solutionUri)) {
                    void vscode.window.showWarningMessage(inactiveSolutionMessage);
                    return;
                }
                const solutionTabs = getTabs().filter(tab => {
                    const editor = getSolutionEditor(tab.input);
                    return editor && hasSameUri(editor.uri, solutionUri);
                });
                const existingTab = solutionTabs.find(tab => getSolutionEditor(tab.input)?.mode === desiredMode)
                    ?? solutionTabs[0];
                const targetGroup = vscode.window.tabGroups?.all.find(group => existingTab && group.tabs.includes(existingTab));
                // Closing the other mode can change focus or renumber the surviving groups.
                const targetViewColumn = targetGroup?.viewColumn ?? viewColumn
                    ?? vscode.window.tabGroups?.activeTabGroup?.viewColumn ?? vscode.ViewColumn.Active;
                if (await closeOtherEditorModes(solutionUri, desiredMode)) {
                    const viewType = desiredMode === 'ui' ? ManageSolutionCustomEditorProvider.viewType : 'default';
                    await commandsProvider.executeCommand('vscode.openWith', solutionUri, viewType, {
                        viewColumn: targetGroup?.viewColumn ?? targetViewColumn,
                        preview: false,
                    });
                }
            } finally {
                switchState.switches--;
            }
        });
    };

    const getEditorLocation = (tab: vscode.Tab): EditorLocation => {
        const group = vscode.window.tabGroups.all.find(group => group.tabs.includes(tab));
        return { group, viewColumn: group?.viewColumn ?? vscode.ViewColumn.Active, preserveFocus: !tab.isActive };
    };
    const openManageSolutionTab = (uri: vscode.Uri, location: EditorLocation) =>
        commandsProvider.executeCommand('vscode.openWith', uri, ManageSolutionCustomEditorProvider.viewType, {
            viewColumn: location.group?.viewColumn ?? location.viewColumn,
            preview: false,
            preserveFocus: location.preserveFocus,
        });

    let closedEditorLocation: EditorLocation | undefined;
    const confirmSolutionChange = async (currentPath: string): Promise<boolean> => {
        const tabsToClose = getTabs().filter(tab => {
            const editor = getSolutionEditor(tab.input);
            return editor && pathsEqual(editor.uri.fsPath, currentPath) && (tab.isDirty || editor.mode === 'ui');
        });
        const uiTab = tabsToClose.find(tab => getSolutionEditor(tab.input)?.mode === 'ui');
        const location = uiTab ? getEditorLocation(uiTab) : undefined;
        let confirmed = false;
        try {
            confirmed = await closeTabs(tabsToClose);
            if (confirmed) {
                closedEditorLocation = location;
            }
            return confirmed;
        } finally {
            if (!confirmed && uiTab && location && !getTabs().includes(uiTab)
                && pathsEqual(solutionManager.loadState.solutionPath, currentPath)) {
                await openManageSolutionTab(vscode.Uri.file(currentPath), location);
            }
        }
    };

    let observedSolutionPath = solutionManager.loadState.solutionPath;
    let replacementPending = false;
    const watchSolutionChanges = solutionManager.onDidChangeLoadState(({ newState }) => {
        const nextPath = newState.solutionPath;
        if (pathsEqual(nextPath, observedSolutionPath)) {
            return;
        }
        observedSolutionPath = nextPath;
        const previousLocation = closedEditorLocation;
        closedEditorLocation = undefined;
        if (!nextPath || replacementPending) {
            return;
        }

        const staleTabs = getTabs().filter(tab => {
            const editor = getSolutionEditor(tab.input);
            return editor?.mode === 'ui' && !pathsEqual(editor.uri.fsPath, nextPath);
        });
        const targetTab = staleTabs.find(tab => tab.isActive) ?? staleTabs[0];
        const location = previousLocation ?? (targetTab && getEditorLocation(targetTab));
        if (!location) {
            return;
        }
        replacementPending = true;
        void (async () => {
            try {
                if (!await closeTabs(staleTabs)) {
                    return;
                }
                let currentPath = solutionManager.loadState.solutionPath;
                while (currentPath) {
                    if (getTabs().some(tab => {
                        const editor = getSolutionEditor(tab.input);
                        return editor?.mode === 'ui' && pathsEqual(editor.uri.fsPath, currentPath);
                    })) {
                        return;
                    }
                    const currentUri = vscode.Uri.file(currentPath);
                    if (!await closeOtherEditorModes(currentUri, 'ui')) {
                        return;
                    }
                    if (!pathsEqual(currentPath, solutionManager.loadState.solutionPath)) {
                        currentPath = solutionManager.loadState.solutionPath;
                        continue;
                    }
                    await openManageSolutionTab(currentUri, location);
                    return;
                }
            } finally {
                replacementPending = false;
            }
        })().catch(error => console.error('Failed to reopen Manage Solution for the active solution:', error));
    });

    const disposable = vscode.Disposable.from(
        watchSolutionChanges,
        watchTabChangesForSingleEditorMode(),
        commandsProvider.registerCommand(
            `${manifest.PACKAGE_NAME}.manageSolution`,
            async () => {
                const solutionPath = solutionManager.loadState.solutionPath;
                if (!solutionPath) {
                    void vscode.window.showWarningMessage('No active solution. Open a .csolution.yml first.');
                    return;
                }
                await openEditor('ui', vscode.Uri.file(solutionPath), fileOpenGroupOrchestrator.getTargetViewColumn('solution-outline'));
                fileOpenGroupOrchestrator.rememberTargetViewColumn('solution-outline', vscode.window.tabGroups.activeTabGroup?.viewColumn);
            }
        ),
        commandsProvider.registerCommand(
            `${manifest.PACKAGE_NAME}.openManageSolutionUiEditor`,
            async (resource?: vscode.Uri, viewColumn?: vscode.ViewColumn) => {
                await openEditor('ui', resource, viewColumn);
            }
        ),
        commandsProvider.registerCommand(
            `${manifest.PACKAGE_NAME}.openManageSolutionTextEditor`,
            async (resource?: vscode.Uri, viewColumn?: vscode.ViewColumn) => {
                await openEditor('text', resource, viewColumn);
            }
        ),
    );
    return { dispose: () => disposable.dispose(), confirmSolutionChange };
}
