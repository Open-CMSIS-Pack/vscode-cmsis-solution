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
import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { TextFile } from '@open-cmsis-pack/cmsis-common/text-file';
import { DocumentCommand } from './document-command';
import { COutlineItem } from '../tree-structure/solution-outline-item';
import { DocManager } from '../../../doc-manager/doc-manager';
import { DocDownload } from '../../../doc-manager/doc-download';
import { documentKey } from '../../../doc-manager/document-info';
import { csolutionFactory } from '../../../solutions/csolution.factory';
import { TargetTypeWrap } from '../../../solutions/files/csolution-wrap';
import { solutionManagerFactory } from '../../../solutions/solution-manager.factories';
import { commandsProviderFactory } from '../../../vscode-api/commands-provider.factories';
import { extensionContextFactory } from '../../../vscode-api/extension-context.factories';
import { textFileSystemFactory } from '../../../__test__/text-file-system';
import { TestDataHandler } from '../../../__test__/test-data';
import * as fsUtils from '../../../utils/fs-utils';

describe('DocumentCommand', () => {
    const testData = new TestDataHandler();
    let localPath: string;
    const name = 'https://example.com/manual.pdf';
    let manager: DocManager;
    let commands: ReturnType<typeof commandsProviderFactory>;
    let solution: ReturnType<typeof csolutionFactory>;
    let solutionManager: ReturnType<typeof solutionManagerFactory>;
    let target: TargetTypeWrap;
    let window: {
        showOpenDialog: jest.Mock;
        showWarningMessage: jest.Mock;
        showErrorMessage: jest.Mock;
    };
    let context: ReturnType<typeof extensionContextFactory>;

    const nodeFor = (parentTag: 'board' | 'device', tag = parentTag as string): COutlineItem => {
        const hardware = new COutlineItem(parentTag);
        hardware.setAttribute('hardwareName', 'Vendor::Selected');
        hardware.addFeature('docParent');
        const node = tag === parentTag ? hardware : hardware.createChild(tag);
        if (tag === 'book') {
            node.setAttribute('docParentId', 'Vendor::Selected');
            node.setAttribute('docParentTag', parentTag);
            node.setAttribute('docLocationType', 'W');
            node.addFeature('docFile');
            node.addFeature('webDoc');
        }
        node.setAttribute('docName', name);
        node.setAttribute('docPath', 'not-the-inventory-identity.pdf');
        return node;
    };

    beforeEach(async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        TextFile.setFileSystem(textFileSystemFactory(new Map()));
        manager = new DocManager();
        await manager.initialize(testData.tmpDir);
        localPath = vscode.Uri.file(path.join(testData.tmpDir, 'source', 'manual.pdf')).fsPath;
        fsUtils.writeTextFile(localPath, 'Selected document');
        target = new TargetTypeWrap(new CTreeItem('target-type'));
        target.board = 'UnresolvedBoard';
        target.device = 'UnresolvedDevice';
        solution = csolutionFactory({
            getActiveTargetTypeWrap: jest.fn().mockReturnValue(target),
            getActiveTargetType: jest.fn().mockReturnValue('Target'),
            getBoardName: jest.fn().mockReturnValue('Vendor::ResolvedBoard'),
            getDeviceNameWithVendor: jest.fn().mockReturnValue('Vendor::ResolvedDevice'),
        });
        solutionManager = solutionManagerFactory({
            getCsolution: jest.fn().mockReturnValue(solution),
            getDocManager: jest.fn().mockReturnValue(manager),
        });
        commands = commandsProviderFactory();
        window = {
            showOpenDialog: jest.fn().mockResolvedValue([vscode.Uri.file(localPath)]),
            showWarningMessage: jest.fn(),
            showErrorMessage: jest.fn(),
        };
        context = extensionContextFactory();
        await new DocumentCommand(solutionManager, commands, window).activate(context);
    });

    afterEach(() => {
        context.subscriptions.forEach(disposable => disposable.dispose());
        manager.dispose();
        testData.rmTmpDir();
        TextFile.setFileSystem();
        jest.restoreAllMocks();
    });

    it('registers the five document commands', () => {
        expect(commands.registerCommand.mock.calls.map(call => call[0])).toEqual([
            DocumentCommand.addCommandId, DocumentCommand.downloadCommandId, DocumentCommand.importCommandId,
            DocumentCommand.removeLocalCopyCommandId, DocumentCommand.removeCommandId,
        ]);
        expect(context.subscriptions).toHaveLength(5);
    });

    it.each(['board', 'device', 'common'] as const)('downloads a document using its %s inventory identity', async parentTag => {
        const node = nodeFor(parentTag === 'board' ? 'board' : 'device', 'book');
        const parentId = parentTag === 'common' ? 'arm-docs' : 'Vendor::Selected';
        node.setAttribute('docParentId', parentId);
        node.setAttribute('docParentTag', parentTag);
        const download = jest.spyOn(manager, 'downloadDocument').mockResolvedValue(manager.file.ensureDoc(name, 'Vendor::Selected', 'board'));

        await commands.mockRunRegistered(DocumentCommand.downloadCommandId, node);

        expect(download).toHaveBeenCalledWith(documentKey(parentId, parentTag, name), {}, expect.any(Function));
        expect(window.showOpenDialog).not.toHaveBeenCalled();
        expect(window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('fulfils a pending landing page request with a selected local PDF', async () => {
        const node = nodeFor('board', 'book');
        const docName = 'https://example.com/login';
        node.setAttribute('docName', docName);
        node.setAttribute('docLocationType', 'H');
        node.setAttribute('features', 'docFile;webLink;docNeedsManualAdd');
        const doc = await manager.addDocument({ board: 'Vendor::Selected' }, docName);
        await manager.requestDocument(documentKey(doc.parentId, doc.parentTag, docName), { reason: 'Read the guide', prompt: false });
        await commands.mockRunRegistered(DocumentCommand.importCommandId, node);
        expect(window.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ filters: { Documents: ['md', 'pdf'] } }));
        expect(window.showErrorMessage).not.toHaveBeenCalled();
        const [stored] = await manager.getDocuments({ board: 'Vendor::Selected' });
        expect(stored.requested).toBeUndefined();
        expect(stored.path).toBe(path.join(doc.indexDir!, 'manual.pdf'));
    });

    it.each(['webDoc', 'webLink'])(
        'ignores Download and Add document manually for an H book with the %s feature', async feature => {
            const node = nodeFor('board', 'book');
            const docName = 'https://example.com/manual.html';
            node.setAttribute('docName', docName);
            node.setAttribute('docLocationType', 'H');
            node.setAttribute('features', `docFile;${feature}`);
            manager.file.ensureDoc(docName, 'Vendor::Selected', 'board');
            const download = jest.spyOn(manager, 'downloadDocument');
            const importDocument = jest.spyOn(manager, 'importDocument');

            await commands.mockRunRegistered(DocumentCommand.downloadCommandId, node);
            await commands.mockRunRegistered(DocumentCommand.importCommandId, node);

            expect(download).not.toHaveBeenCalled();
            expect(importDocument).not.toHaveBeenCalled();
            expect(window.showOpenDialog).not.toHaveBeenCalled();
            expect(window.showWarningMessage).not.toHaveBeenCalled();
            expect(window.showErrorMessage).not.toHaveBeenCalled();
        },
    );

    it.each([
        { command: DocumentCommand.addCommandId, action: 'Overwrite', message: 'The destination file already exists. Overwrite it?' },
        { command: DocumentCommand.downloadCommandId, action: 'Overwrite', message: 'The download destination already exists. Overwrite it?' },
        { command: DocumentCommand.importCommandId, action: 'Overwrite', message: 'The destination file already exists. Overwrite it?' },
    ].flatMap(scenario => ['approve', 'dismiss'].map(decision => ({ ...scenario, decision }))))(
        'confirms $command and handles $decision', async ({ command, action, message, decision }) => {
            manager.dispose();
            manager = new DocManager(undefined, new DocDownload());
            await manager.initialize(testData.tmpDir);
            solutionManager.getDocManager.mockReturnValue(manager);
            const isAdd = command === DocumentCommand.addCommandId;
            const doc = await manager.addDocument({ board: 'Vendor::Selected' }, isAdd ? localPath : name, { title: 'Original title' });
            const previousPath = doc.getDestinationPath();
            fsUtils.writeTextFile(previousPath, 'Existing document');
            doc!.mode = isAdd ? 'user' : undefined;
            doc!.path = previousPath;
            doc!.error = 'Previous error';
            await manager.file.save();
            const before = manager.file.stringify();
            const changed = jest.fn();
            manager.onDidChangeDocuments(changed);
            const download = jest.spyOn(DocDownload.prototype, 'downloadDocument').mockResolvedValue(undefined);
            window.showWarningMessage.mockResolvedValue(decision === 'approve' ? action : undefined);

            await commands.mockRunRegistered(command, nodeFor('board', isAdd ? 'board' : 'book'));

            expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
            expect(window.showWarningMessage).toHaveBeenCalledWith(message, {
                modal: true, detail: expect.stringContaining(previousPath),
            }, action);
            expect(window.showErrorMessage).not.toHaveBeenCalled();
            const approved = decision === 'approve';
            expect(changed).toHaveBeenCalledTimes(approved ? 1 : 0);
            expect(download).toHaveBeenCalledTimes(approved && command === DocumentCommand.downloadCommandId ? 1 : 0);
            if (!approved) {
                expect(manager.file.stringify()).toBe(before);
            } else {
                const stored = manager.file.getDoc(isAdd ? localPath : name, 'Vendor::Selected', 'board');
                expect(stored?.path).toBe(previousPath);
                expect(stored?.error).toBeUndefined();
                expect(stored?.title).toBe(isAdd ? path.basename(localPath) : 'Original title');
            }
        },
    );

    it('does not add error reporting after a download completes', async () => {
        jest.spyOn(manager, 'downloadDocument').mockResolvedValue(manager.file.ensureDoc(name, 'Vendor::Selected', 'board'));

        await commands.mockRunRegistered(DocumentCommand.downloadCommandId, nodeFor('board', 'book'));

        expect(window.showErrorMessage).not.toHaveBeenCalled();
    });

    it.each([DocumentCommand.downloadCommandId, DocumentCommand.importCommandId])('ignores missing and non-web targets for %s', async command => {
        const download = jest.spyOn(manager, 'downloadDocument');
        const importDocument = jest.spyOn(manager, 'importDocument');
        const node = nodeFor('board', 'book');
        node.setAttribute('features', 'docFile');

        await commands.mockRunRegistered(command);
        await commands.mockRunRegistered(command, node);

        expect(download).not.toHaveBeenCalled();
        expect(importDocument).not.toHaveBeenCalled();
        expect(window.showOpenDialog).not.toHaveBeenCalled();
        expect(window.showErrorMessage).not.toHaveBeenCalled();
    });

    it.each(['board', 'device'] as const)('adds a user document to the selected %s rather than the active board', async parentTag => {
        await commands.mockRunRegistered(DocumentCommand.addCommandId, nodeFor(parentTag));

        const doc = manager.file.getDoc(localPath, 'Vendor::Selected', parentTag)!;
        expect(doc.title).toBe('manual.pdf');
        expect(doc.path).toBe(doc.getDestinationPath());
        expect(doc.mode).toBe('user');
        expect(manager.file.getDocs('Vendor::ResolvedBoard', 'board')).toEqual([]);
        expect(window.showOpenDialog).toHaveBeenCalledWith({
            title: 'Add Document', canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
            filters: { Documents: ['md', 'pdf'] },
        });
    });

    it('adds and removes through the active solution row and cancels a stale file selection', async () => {
        const solutionPath = path.join(testData.tmpDir, 'Example.csolution.yml');
        await manager.setActiveSolution(solutionPath);
        const row = new COutlineItem('solution');
        row.addFeature('docParent');
        row.setAttribute('docParentTag', 'solution');
        row.setAttribute('docParentId', 'active');
        row.setAttribute('docSolutionPath', solutionPath);
        await commands.mockRunRegistered(DocumentCommand.addCommandId, row);
        const [added] = manager.getSolutionBooks(solutionPath);
        expect(added.name).toBe(localPath);
        expect(fsUtils.readTextFile(added.path!)).toBe('Selected document');

        const book = row.createChild('book');
        book.addFeature('userDoc');
        book.setAttribute('docParentTag', added.parentTag);
        book.setAttribute('docParentId', added.parentId);
        book.setAttribute('docName', added.name);
        book.setAttribute('docSolutionPath', solutionPath);
        await commands.mockRunRegistered(DocumentCommand.removeCommandId, book);
        expect(manager.getSolutionBooks(solutionPath)).toEqual([]);
        expect(fsUtils.readTextFile(localPath)).toBe('Selected document');

        window.showOpenDialog.mockImplementationOnce(async () => {
            await manager.setActiveSolution(path.join(testData.tmpDir, 'Other.csolution.yml'));
            await manager.setActiveSolution(solutionPath);
            return [vscode.Uri.file(localPath)];
        });
        await commands.mockRunRegistered(DocumentCommand.addCommandId, row);
        expect(manager.getSolutionBooks(solutionPath)).toEqual([]);
        expect(window.showErrorMessage).not.toHaveBeenCalled();
    });

    it.each([DocumentCommand.addCommandId, DocumentCommand.importCommandId, DocumentCommand.removeCommandId])('uses processor-independent device identity for %s', async command => {
        const parentId = 'Vendor::Selected';
        if (command !== DocumentCommand.addCommandId) {
            const doc = manager.file.ensureDoc(name, parentId, 'device');
            doc.mode = command === DocumentCommand.removeCommandId ? 'user' : undefined;
            await manager.file.save();
        }
        const hardware = nodeFor('device');
        hardware.setAttribute('hardwareName', `${parentId}:cm33`);
        const node = command === DocumentCommand.addCommandId ? hardware : hardware.createChild('book');
        node.setAttribute('docName', name);
        if (command !== DocumentCommand.addCommandId) {
            node.setAttribute('docParentId', parentId);
            node.setAttribute('docParentTag', 'device');
            node.setAttribute('docLocationType', 'W');
            node.addFeature('webDoc');
            if (command === DocumentCommand.removeCommandId) {
                node.addFeature('userDoc');
            }
        }

        await commands.mockRunRegistered(command, node);

        if (command === DocumentCommand.removeCommandId) {
            expect(manager.file.getDoc(name, parentId, 'device')).toBeUndefined();
        } else {
            const docName = command === DocumentCommand.addCommandId ? localPath : name;
            const doc = manager.file.getDoc(docName, parentId, 'device')!;
            expect(doc.path).toBe(doc.getDestinationPath());
        }
        expect(manager.file.getDocParents('device').map(parent => parent.id)).toEqual([parentId]);
        expect(window.showErrorMessage).not.toHaveBeenCalled();
    });

    it.each([
        { description: 'unnamed hardware', createNode: () => new COutlineItem('board') },
        { description: 'a book under unnamed hardware', createNode: () => new COutlineItem('device').createChild('book') },
        { description: 'an orphan book', createNode: () => new COutlineItem('book') },
        { description: 'a book under a non-hardware parent', createNode: () => {
            const group = nodeFor('board', 'group');
            group.setAttribute('hardwareName', 'Vendor::Selected');
            return group.createChild('book');
        } },
        { description: 'an unsupported hardware child', createNode: () => nodeFor('board', 'file') },
    ])('leaves inventory unchanged for $description', async ({ createNode }) => {
        manager.file.ensureDoc(name, 'Vendor::Selected', 'board').mode = 'user';
        manager.file.ensureDoc(name, 'Vendor::ResolvedBoard', 'board').mode = 'user';
        const node = createNode();
        node.setAttribute('docName', name);
        const inventory = manager.file.stringify();

        for (const command of [DocumentCommand.addCommandId, DocumentCommand.importCommandId, DocumentCommand.removeCommandId]) {
            await commands.mockRunRegistered(command, node);
            expect(manager.file.stringify()).toBe(inventory);
        }
    });

    it.each([true, false])('uses the active target when called without a node (board specified: %s)', async useBoard => {
        solution.getBoardName.mockReturnValue('Vendor::ResolvedBoard:RevA');
        solution.getDeviceNameWithVendor.mockReturnValue('Vendor::ResolvedDevice:cm33');
        if (!useBoard) {
            target.board = undefined;
        }
        await commands.mockRunRegistered(DocumentCommand.addCommandId);
        const parentTag = useBoard ? 'board' : 'device';
        const parentId = useBoard ? 'Vendor::ResolvedBoard:RevA' : 'Vendor::ResolvedDevice';
        expect(manager.file.getDoc(localPath, parentId, parentTag)?.mode).toBe('user');
        expect(manager.file.getDocParents()).toHaveLength(1);
    });

    it('uses target hardware before build files exist', async () => {
        solution.getBoardName.mockReturnValue('');
        await commands.mockRunRegistered(DocumentCommand.addCommandId);
        expect(manager.file.getDoc(localPath, target.board!, 'board')?.mode).toBe('user');
    });

    it('uses the unqualified device without its processor before build files exist', async () => {
        target.board = undefined;
        target.device = 'UnresolvedDevice:cm33';
        solution.getDeviceNameWithVendor.mockReturnValue('');

        await commands.mockRunRegistered(DocumentCommand.addCommandId);

        expect(manager.file.getDoc(localPath, 'UnresolvedDevice', 'device')?.mode).toBe('user');
        expect(manager.file.getDocParents('device').map(parent => parent.id)).toEqual(['UnresolvedDevice']);
    });

    it('reports missing hardware after selecting a file', async () => {
        solutionManager.getCsolution.mockReturnValue(undefined);
        await commands.mockRunRegistered(DocumentCommand.addCommandId);
        expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
        expect(window.showOpenDialog).toHaveBeenCalledTimes(1);
    });

    it.each([DocumentCommand.addCommandId, DocumentCommand.importCommandId])('does not save on picker cancellation: %s', async command => {
        manager.file.ensureDoc(name, 'Vendor::Selected', 'board');
        const before = manager.file.stringify();
        window.showOpenDialog.mockResolvedValueOnce(undefined);
        await commands.mockRunRegistered(command, nodeFor('board', command === DocumentCommand.addCommandId ? 'board' : 'book'));
        expect(manager.file.stringify()).toBe(before);
    });

    it.each([
        { docName: name, extension: 'pdf' },
        { docName: 'https://example.com/manual.md?download=1', extension: 'md' },
        { docName: 'https://example.com/manual.PDF', extension: 'pdf' },
        { docName: 'https://example.com/manual.docx', extension: 'docx' },
    ])('imports a W document from .$extension using its original identity, retaining URL and mode', async ({ docName, extension }) => {
        const selectedPath = path.join(testData.tmpDir, 'source', `manual.${extension}`);
        fsUtils.writeTextFile(selectedPath, 'Selected document');
        window.showOpenDialog.mockResolvedValueOnce([vscode.Uri.file(selectedPath)]);
        const doc = manager.file.ensureDoc(docName, 'Vendor::Selected', 'board');
        const node = nodeFor('board', 'book');
        node.setAttribute('docName', docName);

        await commands.mockRunRegistered(DocumentCommand.importCommandId, node);

        expect(window.showOpenDialog).toHaveBeenCalledWith({
            title: 'Add document manually', canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
            filters: { Documents: [extension] },
        });
        expect(doc.path).toBe(doc.getDestinationPath());
        expect(doc.path).toBeDefined();
        expect(doc.name).toBe(docName);
        expect(doc.locationType).toBe('W');
        expect(doc.mode).toBeUndefined();
        expect(window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('uses the shared document owner supplied by the outline item', async () => {
        const armName = 'https://developer.arm.com/documentation/ddi0553/latest';
        const doc = manager.file.ensureDoc(armName, 'arm-docs', 'common');
        doc.format = 'pdf';
        doc.id = 'ddi0553';
        doc.version = 'latest';
        await manager.file.save();
        const node = nodeFor('device', 'book');
        node.setAttribute('docName', armName);
        node.setAttribute('docParentId', 'arm-docs');
        node.setAttribute('docParentTag', 'common');

        await commands.mockRunRegistered(DocumentCommand.importCommandId, node);

        expect(window.showOpenDialog).toHaveBeenCalledWith({
            title: 'Add document manually', canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
            filters: { Documents: ['pdf'] },
        });
        expect(manager.file.findDocs(armName).map(doc => doc.path)).toEqual([manager.file.getDoc(armName, 'arm-docs', 'common')?.getDestinationPath()]);
        expect(manager.file.getDoc(armName, 'Vendor::Selected', 'device')).toBeUndefined();
        expect(window.showErrorMessage).not.toHaveBeenCalled();
    });

    it.each(['${CMSIS_PACK_ROOT}/manual.pdf', 'local.pdf'])('ignores a non-web document %s before selecting a file', async docName => {
        const node = nodeFor('board', 'book');
        node.setAttribute('docName', docName);
        node.setAttribute('features', 'docFile');
        const doc = manager.file.ensureDoc(docName, 'Vendor::Selected', 'board');
        await commands.mockRunRegistered(DocumentCommand.importCommandId, node);
        expect(doc.path).toBeUndefined();
        expect(window.showOpenDialog).not.toHaveBeenCalled();
    });

    it.each(['board', 'device', 'common'] as const)('removes a local copy using its %s inventory identity', async parentTag => {
        const parentId = parentTag === 'common' ? 'arm-docs' : 'Vendor::Selected';
        const doc = manager.file.ensureDoc(name, parentId, parentTag);
        if (parentTag === 'common') {
            doc.id = 'manual';
            doc.version = '1';
            doc.format = 'pdf';
        }
        await manager.file.save();
        expect(await manager.importDocument(documentKey(parentId, parentTag, name), localPath)).toHaveProperty('path');
        const node = nodeFor(parentTag === 'board' ? 'board' : 'device', 'book');
        node.setAttribute('docParentId', parentId);
        node.setAttribute('docParentTag', parentTag);
        node.addFeature('localCopy');

        await commands.mockRunRegistered(DocumentCommand.removeLocalCopyCommandId, node);

        expect(manager.file.getDoc(name, parentId, parentTag)).toEqual(expect.objectContaining({ name, path: undefined }));
        expect(window.showOpenDialog).not.toHaveBeenCalled();
        expect(window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('ignores removal of a remote reference without a managed copy', async () => {
        const remove = jest.spyOn(manager, 'removeLocalCopy');
        await commands.mockRunRegistered(DocumentCommand.removeLocalCopyCommandId, nodeFor('board', 'book'));
        expect(remove).not.toHaveBeenCalled();
    });

    it('reports local-copy removal failure for a stale outline target', async () => {
        manager.file.ensureDoc(name, 'Vendor::Selected', 'board');
        await manager.file.save();
        const node = nodeFor('board', 'book');
        node.addFeature('localCopy');

        await commands.mockRunRegistered(DocumentCommand.removeLocalCopyCommandId, node);

        expect(window.showErrorMessage).toHaveBeenCalledWith('Failed to remove the local copy.');
        expect(manager.file.getDoc(name, 'Vendor::Selected', 'board')).toBeDefined();
    });

    it.each([undefined, 'future', 'user'])('removes only user entries through the command: %s', async mode => {
        const doc = manager.file.ensureDoc(name, 'Vendor::Selected', 'board');
        doc.item!.setValue('mode', mode);
        const node = nodeFor('board', 'book');
        if (mode === 'user') {
            node.addFeature('userDoc');
        }
        await commands.mockRunRegistered(DocumentCommand.removeCommandId, node);
        expect(manager.file.getDoc(name, 'Vendor::Selected', 'board')?.item).toBe(mode === 'user' ? undefined : doc.item);
        expect(window.showOpenDialog).not.toHaveBeenCalled();
    });

    it('uses the current active target after browsing when called without a node', async () => {
        window.showOpenDialog.mockImplementationOnce(async () => {
            target.board = undefined;
            return [vscode.Uri.file(localPath)];
        });
        await commands.mockRunRegistered(DocumentCommand.addCommandId);
        expect(manager.file.getDoc(localPath, 'Vendor::ResolvedDevice', 'device')?.mode).toBe('user');
        expect(window.showWarningMessage).not.toHaveBeenCalled();
    });

    it('uses current document metadata after browsing', async () => {
        manager.file.ensureDoc(name, 'Vendor::Selected', 'board');
        await manager.file.save();
        window.showOpenDialog.mockImplementationOnce(async () => {
            manager.file.getDoc(name, 'Vendor::Selected', 'board')!.title = 'Updated while browsing';
            return [vscode.Uri.file(localPath)];
        });
        await commands.mockRunRegistered(DocumentCommand.importCommandId, nodeFor('board', 'book'));
        const doc = manager.file.getDoc(name, 'Vendor::Selected', 'board');
        expect(doc?.title).toBe('Updated while browsing');
        expect(doc?.path).toBe(doc?.getDestinationPath());
    });

    it('does not recreate a document removed from the manager while browsing', async () => {
        manager.file.ensureDoc(name, 'Vendor::Selected', 'board');
        await manager.file.save();
        window.showOpenDialog.mockImplementationOnce(async () => {
            await manager.file.removeDoc(name, 'Vendor::Selected', 'board');
            return [vscode.Uri.file(localPath)];
        });
        await commands.mockRunRegistered(DocumentCommand.importCommandId, nodeFor('board', 'book'));
        expect(manager.file.getDoc(name, 'Vendor::Selected', 'board')).toBeUndefined();
        expect(window.showErrorMessage).toHaveBeenCalledWith(`Unknown document: ${name}`);
    });

    it('checks the current mode before removing a document', async () => {
        const doc = manager.file.ensureDoc(name, 'Vendor::Selected', 'board');
        doc.mode = 'user';
        await manager.file.save();
        doc.mode = undefined;

        const node = nodeFor('board', 'book');
        node.addFeature('userDoc');
        await commands.mockRunRegistered(DocumentCommand.removeCommandId, node);

        expect(manager.file.getDoc(name, 'Vendor::Selected', 'board')).toBeDefined();
    });

    it.each([DocumentCommand.addCommandId, DocumentCommand.importCommandId, DocumentCommand.removeCommandId])('uses the existing manager without reinitializing: %s', async command => {
        const doc = manager.file.ensureDoc(name, 'Vendor::Selected', 'board');
        doc.mode = command === DocumentCommand.removeCommandId ? 'user' : undefined;
        await manager.file.save();
        const initialize = jest.spyOn(manager, 'initialize');
        const node = nodeFor('board', command === DocumentCommand.addCommandId ? 'board' : 'book');
        if (command === DocumentCommand.removeCommandId) {
            node.addFeature('userDoc');
        }
        await commands.mockRunRegistered(command, node);
        expect(solutionManager.getDocManager).toHaveBeenCalledTimes(1);
        expect(initialize).not.toHaveBeenCalled();
        expect(window.showErrorMessage).not.toHaveBeenCalled();
    });

});
