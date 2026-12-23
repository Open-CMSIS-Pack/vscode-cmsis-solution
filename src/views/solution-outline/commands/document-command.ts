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

import * as path from 'node:path';
import * as vscode from 'vscode';
import { PACKAGE_NAME } from '../../../manifest';
import { SolutionManager } from '../../../solutions/solution-manager';
import { CommandsProvider } from '../../../vscode-api/commands-provider';
import { COutlineItem } from '../tree-structure/solution-outline-item';
import { getDocParentId } from '../../../doc-manager/docs-yaml-file';
import { documentKey, documentParent, DocumentFailure } from '../../../doc-manager/document-info';

export async function pickDocument(title: string, extensions = ['md', 'pdf'], window: Pick<typeof vscode.window, 'showOpenDialog'> = vscode.window): Promise<string | undefined> {
    const selected = await window.showOpenDialog({
        title, canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { Documents: extensions },
    });
    return selected?.[0]?.scheme === 'file' ? selected[0].fsPath : undefined;
}

export class DocumentCommand {
    public static readonly addCommandId = `${PACKAGE_NAME}.addDocument`;
    public static readonly downloadCommandId = `${PACKAGE_NAME}.downloadDocument`;
    public static readonly importCommandId = `${PACKAGE_NAME}.importDocument`;
    public static readonly removeLocalCopyCommandId = `${PACKAGE_NAME}.removeLocalCopy`;
    public static readonly removeCommandId = `${PACKAGE_NAME}.removeDocument`;

    constructor(
        private readonly solutionManager: SolutionManager,
        private readonly commandsProvider: CommandsProvider,
        private readonly window: Pick<typeof vscode.window, 'showOpenDialog' | 'showWarningMessage' | 'showErrorMessage'> = vscode.window,
    ) { }

    public async activate(context: Pick<vscode.ExtensionContext, 'subscriptions'>): Promise<void> {
        const register = (id: string, action: (node?: COutlineItem) => Promise<void>) =>
            this.commandsProvider.registerCommand(id, async (node?: COutlineItem) => {
                try {
                    await action.call(this, node);
                } catch (error) {
                    if (!(error instanceof DocumentFailure && error.error.kind === 'cancelled')) {
                        await this.window.showErrorMessage(error instanceof Error ? error.message : String(error));
                    }
                }
            });
        context.subscriptions.push(
            register(DocumentCommand.addCommandId, this.addDocument),
            register(DocumentCommand.downloadCommandId, this.downloadDocument),
            register(DocumentCommand.importCommandId, this.importDocument),
            register(DocumentCommand.removeLocalCopyCommandId, this.removeLocalCopy),
            register(DocumentCommand.removeCommandId, this.removeDocument),
        );
    }

    private getTarget(node?: COutlineItem): { parentId: string; parentTag: string } | undefined {
        if (node) {
            const isParent = node.getFeatures().split(';').includes('docParent');
            const parentTag = node.getAttribute('docParentTag') ?? (isParent ? node.getTag() : undefined);
            const parentId = node.getAttribute('docParentId')
                ?? (isParent ? getDocParentId(node.getAttribute('hardwareName'), parentTag) : undefined);
            if (parentTag === 'solution' && !this.isActiveSolution(node)) {
                return undefined;
            }
            return parentId && parentTag ? { parentId, parentTag } : undefined;
        }
        const solution = this.solutionManager.getCsolution();
        const targetType = solution?.getActiveTargetTypeWrap();
        const parentTag = targetType?.board ? 'board' : 'device';
        const parentId = getDocParentId(parentTag === 'board'
            ? solution?.getBoardName() || targetType?.board
            : solution?.getDeviceNameWithVendor() || targetType?.device, parentTag);
        return parentId ? { parentId, parentTag } : undefined;
    }

    private isActiveSolution(node: COutlineItem): boolean {
        const solutionPath = node.getAttribute('docSolutionPath');
        return !!solutionPath && solutionPath === this.solutionManager.getDocManager().activeSolution?.path;
    }

    private async addDocument(node?: COutlineItem): Promise<void> {
        const solutionDocuments = node?.getTag() === 'solution' ? this.solutionManager.getDocManager() : undefined;
        const activeSolution = solutionDocuments?.activeSolution;
        if (solutionDocuments && (!activeSolution || activeSolution.path !== node?.getAttribute('docSolutionPath'))) {
            return;
        }
        const localPath = await pickDocument('Add Document', undefined, this.window);
        if (!localPath || (solutionDocuments && activeSolution !== solutionDocuments.activeSolution)) {
            return;
        }
        const manager = solutionDocuments ?? this.solutionManager.getDocManager();
        const target = (!node || node.getFeatures().split(';').includes('docParent')) ? this.getTarget(node) : undefined;
        if (!target) {
            await this.window.showWarningMessage('Select a board or device, or activate a target type with board or device hardware.');
            return;
        }
        await manager.addDocument(documentParent(target.parentId, target.parentTag), localPath, { title: path.basename(localPath) },
            paths => this.confirmReplacement('The destination file already exists. Overwrite it?', 'Overwrite', paths.join('\n')));
    }

    private async downloadDocument(node?: COutlineItem): Promise<void> {
        const target = node?.getFeatures().split(';').includes('webDoc') && node.getAttribute('docLocationType') === 'W' ? this.getTarget(node) : undefined;
        const name = node?.getAttribute('docName');
        if (!target || !name) {
            return;
        }
        const manager = this.solutionManager.getDocManager();
        await manager.downloadDocument(documentKey(target.parentId, target.parentTag, name), {}, existingPaths => this.confirmReplacement(
            'The download destination already exists. Overwrite it?', 'Overwrite', existingPaths.join('\n'),
        ));
    }

    private async importDocument(node?: COutlineItem): Promise<void> {
        const location = node?.getAttribute('docLocationType');
        if (!node || (location !== 'W' && location !== 'H')) {
            return;
        }
        const manager = this.solutionManager.getDocManager();
        const activeSolution = manager.activeSolution;
        const target = this.getTarget(node);
        const name = node.getAttribute('docName');
        if (!target || !name) {
            return;
        }
        const doc = manager.getDocument(name, target.parentId, target.parentTag);
        if (!doc || (!doc.isWebDoc() && !(doc.locationType === 'H' && doc.requested))) {
            return;
        }
        const extensions = doc.isWebDoc()
            ? [(doc.format || path.extname(doc.getDestinationPath()).slice(1)).toLowerCase()] : undefined;
        const localPath = await pickDocument('Add document manually', extensions, this.window);
        if (!localPath) {
            return;
        }
        if (target.parentTag === 'solution' && activeSolution !== manager.activeSolution) {
            return;
        }
        await manager.importDocument(documentKey(target.parentId, target.parentTag, name), localPath, {}, existingPaths => this.confirmReplacement(
            'The destination file already exists. Overwrite it?', 'Overwrite', existingPaths.join('\n'),
        ));
    }

    private async removeLocalCopy(node?: COutlineItem): Promise<void> {
        const target = node?.getFeatures().split(';').includes('localCopy') ? this.getTarget(node) : undefined;
        const name = node?.getAttribute('docName');
        if (!target || !name) {
            return;
        }
        const manager = this.solutionManager.getDocManager();
        if (!await manager.removeLocalCopy(documentKey(target.parentId, target.parentTag, name))) {
            await this.window.showErrorMessage('Failed to remove the local copy.');
        }
    }

    private async removeDocument(node?: COutlineItem): Promise<void> {
        const manager = this.solutionManager.getDocManager();
        const target = node?.getFeatures().split(';').includes('userDoc') ? this.getTarget(node) : undefined;
        const name = node?.getAttribute('docName');
        if (!target || !name) {
            return;
        }
        if (!await manager.removeDocument(documentKey(target.parentId, target.parentTag, name))) {
            await this.window.showErrorMessage('Failed to remove the document.');
        }
    }

    private async confirmReplacement(message: string, action: string, detail: string): Promise<boolean> {
        return await this.window.showWarningMessage(message, { modal: true, detail }, action) === action;
    }

}
