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
import { gte, valid } from 'semver';
import { CommandsProvider } from '../../../vscode-api/commands-provider';
import { COutlineItem } from '../tree-structure/solution-outline-item';
import { PACKAGE_NAME, README_FILE_PATH } from '../../../manifest';
import path from 'path';
import { SolutionManager } from '../../../solutions/solution-manager';
import { IOpenFileExternal } from '../../../open-file-external-if';
import { contextDescriptorFromString } from '../../../solutions/descriptors/descriptors';
import { existsSync } from 'fs';
import type { ConfigWizardAnnotationChecker } from '../../../utils/config-wizard-checker';
import { configWizardAnnotationChecker } from '../../../utils/config-wizard-checker';
import { openFileWithPolicy } from '../../file-open-policy';
import { FileOpenGroupOrchestrator, FileOpenGroupOrchestratorImpl } from '../../file-open-group-orchestrator';
import { fileExists } from '../../../utils/fs-utils';

export const openSourceSmartCommandId = `${PACKAGE_NAME}.openSourceFileSmart`;

export class OpenCommand {
    public static readonly openSolutionCommandId = `${PACKAGE_NAME}.openSolutionFile`;
    public static readonly openProjectCommandId = `${PACKAGE_NAME}.openProjectFile`;
    public static readonly openPrjConfCommandId = `${PACKAGE_NAME}.openPrjConfFile`;
    public static readonly openPrjCmakeCommandId = `${PACKAGE_NAME}.openPrjCmakeFile`;
    public static readonly openLayerCommandId = `${PACKAGE_NAME}.openLayerFile`;
    public static readonly openLinkerCommandId = `${PACKAGE_NAME}.openLinkerMapFile`;
    public static readonly openDocCommandId = `${PACKAGE_NAME}.openDocFile`;
    public static readonly openSourceSmartCommandId = openSourceSmartCommandId;
    public static readonly openHelpCommandId = `${PACKAGE_NAME}.openHelp`;
    public static readonly showWhatsNewCommandId = `${PACKAGE_NAME}.showWhatsNew`;
    public static readonly openZephyrTerminalCommandId = `${PACKAGE_NAME}.openZephyrTerminal`;
    public static readonly openCMakeTerminalCommandId = `${PACKAGE_NAME}.openCMakeTerminal`;
    private static readonly configWizardViewType = `${PACKAGE_NAME}.configWizard`;
    private static readonly configWizardCandidateExtensions = new Set(['.h', '.c', '.cpp', '.dbgconf', '.s', '.sct']);

    constructor(
        private readonly solutionManager: SolutionManager,
        private readonly commandsProvider: CommandsProvider,
        private readonly openFileExternal: IOpenFileExternal,
        private readonly annotationChecker: ConfigWizardAnnotationChecker = configWizardAnnotationChecker,
        private readonly fileOpenGroupOrchestrator: FileOpenGroupOrchestrator = new FileOpenGroupOrchestratorImpl(),
    ) { }

    public async activate(context: Pick<vscode.ExtensionContext, 'subscriptions'>) {
        const keilPack = vscode.extensions.getExtension<void>('arm.keil-studio-pack');
        let helpFilePath : string | undefined = undefined;
        if (keilPack?.extensionPath) {
            helpFilePath = path.join(keilPack.extensionPath, 'guide');
        }

        const updateWhatsNewAvailability = () => this.commandsProvider.executeCommand(
            'setContext', `${PACKAGE_NAME}.whatsNewAvailable`, this.isWhatsNewAvailable());
        await updateWhatsNewAvailability();
        context.subscriptions.push(vscode.extensions.onDidChange(updateWhatsNewAvailability));

        context.subscriptions.push(
            this.commandsProvider.registerCommand(OpenCommand.showWhatsNewCommandId, async () => {
                if (!this.isWhatsNewAvailable()) {
                    await vscode.window.showInformationMessage("What's New requires Keil Studio Pack version 1.22.0 or later.");
                    return;
                }
                try {
                    await this.commandsProvider.executeCommand('keil-studio.showWhatsNew');
                } catch {
                    await vscode.window.showInformationMessage("Unable to open What's New in Keil Studio Pack.");
                }
            }, this),
            this.commandsProvider.registerCommand(OpenCommand.openSolutionCommandId, () => this.openSolutionFile(), this),
            this.commandsProvider.registerCommand(OpenCommand.openProjectCommandId, (node: COutlineItem) =>
                this.commandHandler(OpenCommand.openProjectCommandId, node), this),
            this.commandsProvider.registerCommand(OpenCommand.openPrjConfCommandId, (node: COutlineItem) =>
                this.commandHandler(OpenCommand.openPrjConfCommandId, node), this),
            this.commandsProvider.registerCommand(OpenCommand.openPrjCmakeCommandId, (node: COutlineItem) =>
                this.commandHandler(OpenCommand.openPrjCmakeCommandId, node), this),
            this.commandsProvider.registerCommand(OpenCommand.openLayerCommandId, (node: COutlineItem) =>
                this.commandHandler(OpenCommand.openLayerCommandId, node), this),
            this.commandsProvider.registerCommand(OpenCommand.openLinkerCommandId, (node: COutlineItem) =>
                this.commandHandler(OpenCommand.openLinkerCommandId, node), this),
            this.commandsProvider.registerCommand(OpenCommand.openDocCommandId, (node: COutlineItem) =>
                this.commandHandler(OpenCommand.openDocCommandId, node), this),
            this.commandsProvider.registerCommand(OpenCommand.openSourceSmartCommandId, (uri: vscode.Uri) =>
                this.openSourceFile(uri), this),
            this.commandsProvider.registerCommand(OpenCommand.openZephyrTerminalCommandId, (node: COutlineItem) => {
                this.openTerminal(node, 'Zephyr');
            }, this),
            this.commandsProvider.registerCommand(OpenCommand.openCMakeTerminalCommandId, (node: COutlineItem) => {
                this.openTerminal(node, 'CMake');
            }, this),
            this.commandsProvider.registerCommand(OpenCommand.openHelpCommandId, (section: string = 'index.html') => {
                const nonSiblingPath = path.isAbsolute(section) || (path.normalize(section).startsWith('..'));
                if (helpFilePath && existsSync(helpFilePath) && !nonSiblingPath) {
                    return this.openFile(path.join(helpFilePath, section), true);
                } else {
                    return this.openFile(README_FILE_PATH, false);
                }
            }, this),
        );
    }

    private isWhatsNewAvailable(): boolean {
        const version = vscode.extensions.getExtension('arm.keil-studio-pack')?.packageJSON?.version;
        return typeof version === 'string' && !!valid(version) && gte(version, '1.22.0');
    }

    private commandHandler(command: string, node: COutlineItem): Promise<void> | undefined {
        const filePath = this.getFilePathForCommand(command, node);
        if (filePath) {
            const openExternal = command === OpenCommand.openDocCommandId;
            if (openExternal && node.getAttribute('docParentTag') === 'solution'
                && path.isAbsolute(filePath) && filePath.toLowerCase().endsWith('.md')) {
                return Promise.resolve(this.commandsProvider.executeCommand<void>('markdown.showPreview', vscode.Uri.file(filePath)));
            }
            return this.openFile(filePath, openExternal);
        }
        return undefined;
    }

    private openSourceFile(uri: vscode.Uri | undefined): Promise<void> | undefined {
        if (!uri) {
            return undefined;
        }

        return this.openFile(uri.fsPath, false);
    }

    public isConfigWizardCandidate(filePath: string): boolean {
        return OpenCommand.configWizardCandidateExtensions.has(path.extname(filePath).toLowerCase());
    }

    public async resolveSourceFileCommand(uri: vscode.Uri): Promise<vscode.Command> {
        const useConfigWizard = await this.shouldOpenConfigWizard(uri.fsPath);
        // Keep failed detection on the smart path so a later open can retry it.
        if (useConfigWizard !== false) {
            return { command: openSourceSmartCommandId, title: 'Open', arguments: [uri] };
        }

        return {
            command: 'vscode.open',
            title: 'Open',
            arguments: [uri, { viewColumn: this.fileOpenGroupOrchestrator.getTargetViewColumn('solution-outline') }],
        };
    }

    private async openSolutionFile(): Promise<void> {
        const solutionPath = this.solutionManager.loadState.solutionPath;
        if (!solutionPath) {
            return;
        }

        if (solutionPath.endsWith('.csolution.yaml')) {
            await this.openFile(solutionPath);
            return;
        }

        await this.commandsProvider.executeCommand(
            `${PACKAGE_NAME}.openManageSolutionTextEditor`,
            vscode.Uri.file(solutionPath),
            this.fileOpenGroupOrchestrator.getTargetViewColumn('solution-outline'),
        );
        this.fileOpenGroupOrchestrator.rememberTargetViewColumn('solution-outline', vscode.window.tabGroups.activeTabGroup?.viewColumn);
    }

    private getFilePathForCommand(command: string, node: COutlineItem): string | undefined {
        if (command === OpenCommand.openDocCommandId) {
            const name = node.getAttribute('docName');
            const parentId = node.getAttribute('docParentId');
            const parentTag = node.getAttribute('docParentTag');
            const manager = this.solutionManager.getDocManager();
            if (parentTag === 'solution' && (!manager.activeSolution || node.getAttribute('docSolutionPath') !== manager.activeSolution.path)) {
                return undefined;
            }
            const doc = name && parentId && parentTag ? manager.getDocument(name, parentId, parentTag) : undefined;
            if (parentTag === 'solution' && !doc) {
                return undefined;
            }
            const localPath = doc ? doc.path : node.getAttribute('docPath');
            if (localPath && fileExists(localPath)) {
                return localPath;
            }
            return doc?.mode === 'user' && !doc.isWeb() ? undefined : name || node.getAttribute('docPath');
        } else if (command === OpenCommand.openPrjConfCommandId) {
            return node.getAttribute('prjConfPath');
        } else if (command === OpenCommand.openPrjCmakeCommandId) {
            return node.getAttribute('prjCmakePath');
        }
        return node.getAttribute('resourcePath');
    }

    private async openFile(filePath: string, openExternal?: boolean): Promise<void> {
        if (openExternal) {
            this.openFileExternal.openFile(filePath);
            return;
        }

        const targetViewColumn = this.fileOpenGroupOrchestrator.getTargetViewColumn('solution-outline');
        const hasSharedTargetGroup = targetViewColumn !== vscode.ViewColumn.Active;

        await openFileWithPolicy(filePath, this.commandsProvider, {
            ...(hasSharedTargetGroup
                ? {
                    markdownPreviewMode: 'editor' as const,
                    viewColumn: targetViewColumn,
                }
                : {
                    markdownPreviewTarget: 'active' as const,
                }),
            configWizard: {
                viewType: OpenCommand.configWizardViewType,
                shouldOpen: async path => await this.shouldOpenConfigWizard(path) ?? false,
            },
        });

        this.fileOpenGroupOrchestrator.rememberTargetViewColumn('solution-outline', vscode.window.tabGroups.activeTabGroup?.viewColumn);
    }

    private async shouldOpenConfigWizard(filePath: string): Promise<boolean | undefined> {
        if (!this.isConfigWizardCandidate(filePath)) {
            return false;
        }

        try {
            return await this.annotationChecker.hasAnnotations(filePath);
        } catch {
            return undefined;
        }
    }

    private openTerminal(node: COutlineItem, terminalType: 'Zephyr' | 'CMake'): void {
        const context = node.getAttribute('label');
        if (context) {
            const cbuildMap = this.solutionManager.getCsolution()?.cbuildYmlRoot;
            if (cbuildMap) {
                const cbuild = [...cbuildMap.keys()].find(
                    key => path.basename(key, '.cbuild.yml') === context) ?? undefined;
                if (cbuild) {
                    const buildDir = path.dirname(cbuild);
                    const terminal = vscode.window.createTerminal({
                        name: `${terminalType} ${contextDescriptorFromString(context).projectName}`,
                        cwd: buildDir,
                    });
                    terminal.show();
                }
            }
        }
    }
}
