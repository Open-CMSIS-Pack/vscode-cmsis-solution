/**
 * Copyright 2025-2026 Arm Limited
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

import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';
import { JsonFile } from '@open-cmsis-pack/cmsis-common/json-file';
import { parseYamlToCTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item-yaml-parser';
import { CSolution } from '../../../solutions/csolution';
import { SolutionRpcData } from '../../../solutions/solution-rpc-data';
import { csolutionServiceFactory } from '../../../json-rpc/csolution-rpc-client.factory';
import { HardwareItemBuilder } from './solution-outline-hardware-item';
import { TestDataHandler } from '../../../__test__/test-data';
import path from 'node:path';
import { documentKey } from '../../../doc-manager/document-info';
import { DocDownload } from '../../../doc-manager/doc-download';
import { DocManager } from '../../../doc-manager/doc-manager';
import * as fsUtils from '../../../utils/fs-utils';

describe('HardwareItemBuilder', () => {
    let cSolFile: string;
    let tmpSolutionDir: string;
    let docManager: DocManager;
    const testDataHandler = new TestDataHandler();

    beforeAll(async () => {
        tmpSolutionDir = testDataHandler.copyTestDataToTmp('solutions');
        cSolFile = path.join(tmpSolutionDir, 'USBD', 'USB_Device.csolution.yml');
    });

    beforeEach(() => {
        docManager = new DocManager();
        docManager.file.fileName = testDataHandler.tmpFileName(path.join('.docs', 'docs.yml'));
    });

    afterEach(() => {
        docManager.dispose();
        jest.restoreAllMocks();
    });

    afterAll(async () => {
        testDataHandler.dispose();
    });

    it('shows matching core documents with their shared inventory owner', async () => {
        const csolution = new CSolution();
        await csolution.load(cSolFile);
        const manager = new DocManager(path.resolve('src/doc-manager/arm-docs.json'));
        await manager.initialize(testDataHandler.tmpFileName('.arm-docs'));
        const build = new CTreeItem('build');
        build.createChild('processor').setValue('core', 'Cortex-M4');
        build.setValue('device', 'ARM::SSE-315');
        await manager.addBooks(build);
        const builder = new HardwareItemBuilder(csolution, undefined, manager);
        const hardware = [...builder.createHardwareNodes(csolution, build).values()].find(item => item.getTag() === 'device')!;
        const books = hardware.getChildren();
        expect(books.some(book => book.getAttribute('docName')?.includes('/ddi0439/b'))).toBe(true);
        expect(books.every(book => book.getAttribute('docParentTag') === 'common' && book.getAttribute('docParentId') === 'arm-docs')).toBe(true);
        build.setValue('device', 'Vendor::Other');
        const otherHardware = [...builder.createHardwareNodes(csolution, build).values()].find(item => item.getTag() === 'device')!;
        expect(otherHardware.getChildren().map(book => book.getAttribute('docName'))).toEqual(books.map(book => book.getAttribute('docName')));
        manager.dispose();
    });

    it('shows manuals for each NPU reported on the device node', async () => {
        const csolution = new CSolution();
        await csolution.load(cSolFile);
        const manager = new DocManager(path.resolve('src/doc-manager/arm-docs.json'));
        await manager.initialize(testDataHandler.tmpFileName('.npu-docs'));
        const rpcData = new SolutionRpcData(csolutionServiceFactory());
        jest.spyOn(rpcData, 'device', 'get').mockReturnValue({
            id: csolution.getDeviceNameWithVendor(),
            npu: [{ n: 'Ethos-U55' }, { n: 'Ethos-U85', m: '256MACs' }],
        });

        const builder = new HardwareItemBuilder(csolution, rpcData, manager);
        const hardware = [...builder.createHardwareNodes(csolution).values()].find(item => item.getTag() === 'device')!;
        expect(hardware.getChildren().filter(book => book.getAttribute('docName')?.match(/\/(102420|102023|102685|102684)\//))
            .map(book => book.getAttribute('label'))).toEqual([
            'Arm Ethos-U55 NPU Technical Reference Manual',
            'Arm Ethos-U85 NPU Technical Overview',
            'Arm Ethos-U85 NPU Technical Reference Manual',
        ]);
        manager.dispose();
    });

    it('reuses hardware nodes and appends device books without duplicating children', async () => {
        const csolution = new CSolution();
        expect(await csolution.load(cSolFile)).toBe(ETextFileResult.Success);
        const build = csolution.getCbuildTop()!;
        build.createChild('dbgconf').createChild('-').setValue('file', '.cmsis/device.dbgconf');
        const boardId = csolution.getBoardName();
        const deviceId = csolution.getDeviceNameWithVendor();
        const name = 'https://example.com/manual.pdf';
        docManager.file.ensureDoc(name, boardId, 'board').title = 'Board guide';
        docManager.file.ensureDoc(name, deviceId, 'device').title = 'Device guide';
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const nodes = builder.createHardwareNodes(csolution, build);
        const board = nodes.get(boardId)!;
        const device = nodes.get(deviceId)!;

        const additionalName = 'https://example.com/additional.pdf';
        docManager.file.ensureDoc(additionalName, boardId, 'board').title = 'Additional board guide';
        docManager.file.ensureDoc(additionalName, deviceId, 'device').title = 'Device guide';
        const alphabeticalName = 'https://example.com/alphabetical.pdf';
        docManager.file.ensureDoc(alphabeticalName, deviceId, 'device').title = 'A device guide';
        builder.createHardwareNodes(csolution, build, nodes);
        builder.createHardwareNodes(csolution, build, nodes);

        expect(nodes.size).toBe(2);
        expect(nodes.get(boardId)).toBe(board);
        expect(nodes.get(deviceId)).toBe(device);
        expect(board.getChildren().map(item => item.getAttribute('label'))).toEqual(['Board guide']);
        expect(device.getChildren().map(item => [item.getTag(), item.getAttribute('label')])).toEqual([
            ['file', 'device.dbgconf'],
            ['book', 'A device guide'],
            ['book', 'Device guide'],
            ['book', 'Device guide'],
        ]);
        expect(device.getChildren().filter(item => item.getTag() === 'book').map(item => item.getAttribute('docName')))
            .toEqual([alphabeticalName, name, additionalName]);
        expect(device.getChildren().every(item => item.getParent() === device)).toBe(true);
        expect(device.getFeatures()).toBe('docParent');
    });

    it('adds distinct dbgconf files from later cbuilds to an existing device node', async () => {
        const csolution = new CSolution();
        expect(await csolution.load(cSolFile)).toBe(ETextFileResult.Success);
        const builds = [...csolution.cbuildYmlRoot.values()].map(root => root.getChildItem()!);
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const nodes = builder.createHardwareNodes(csolution);
        const device = nodes.get(csolution.getDeviceNameWithVendor())!;
        expect(device.getChildren()).toEqual([]);

        const fileName = '.cmsis/device.dbgconf';
        const filePaths: string[] = [];
        for (const cbuild of builds) {
            cbuild.createChild('dbgconf').createChild('-').setValue('file', fileName);
            filePaths.push(cbuild.resolvePath(fileName));
            builder.createHardwareNodes(csolution, cbuild, nodes);
            builder.createHardwareNodes(csolution, cbuild, nodes);
        }

        const expectedPaths = [...new Set(filePaths)];
        expect(expectedPaths.length).toBeGreaterThan(1);
        expect(nodes.get(csolution.getDeviceNameWithVendor())).toBe(device);
        expect(device.getChildren().map(item => [item.getTag(), item.getAttribute('label'), item.getAttribute('resourcePath')]))
            .toEqual(expectedPaths.map(filePath => ['file', 'device.dbgconf', filePath]));
        expect(nodes.get(csolution.getBoardName())!.getChildren()).toEqual([]);
    });

    it.each(['board', 'device'] as const)('includes inventory-only documents in %s books', async parentTag => {
        const csolution = new CSolution();
        const loadResult = await csolution.load(cSolFile);
        expect(loadResult).toEqual(ETextFileResult.Success);

        const parentId = parentTag === 'board' ? csolution.getBoardName() : csolution.getDeviceNameWithVendor();
        const guidePath = path.join(testDataHandler.tmpDir, 'guide.pdf');
        const referencePath = path.join(testDataHandler.tmpDir, 'reference.pdf');
        const guide = docManager.file.ensureDoc(guidePath, parentId, parentTag);
        guide.title = 'Inventory guide';
        guide.path = guidePath;
        const reference = docManager.file.ensureDoc(referencePath, parentId, parentTag);
        reference.title = 'Inventory reference';
        reference.path = referencePath;
        expect(await docManager.file.save()).toBe(ETextFileResult.Success);

        const root = parseYamlToCTreeItem(`
            build:
              ${parentTag}: ${parentId}
              ${parentTag}-books:
                - name: reported.pdf
                  title: Cbuild manual`);
        root!.rootFileName = cSolFile;

        await docManager.addBooks(root!.getChild() as CTreeItem);
        const inventory = docManager.file.stringify();
        const addBooks = jest.spyOn(docManager, 'addBooks');
        const hwItemBuilder = new HardwareItemBuilder(csolution, undefined, docManager);
        const hwNodes = hwItemBuilder.createHardwareNodes(csolution, root?.getChild() as CTreeItem);
        const books = hwNodes.get(parentId)?.getChildren().map(book => ({
            tag: book.getTag(),
            label: book.getAttribute('label'),
            docPath: book.getAttribute('docPath'),
        }));

        expect(books).toEqual([
            { tag: 'book', label: 'Cbuild manual', docPath: path.join(path.dirname(cSolFile), 'reported.pdf') },
            { tag: 'book', label: 'Inventory guide', docPath: guidePath },
            { tag: 'book', label: 'Inventory reference', docPath: referencePath },
        ]);
        expect(addBooks).not.toHaveBeenCalled();
        expect(docManager.file.stringify()).toBe(inventory);
    });

    it.each(['board', 'device'] as const)('exposes exact %s document identity and W/H/user command eligibility', async parentTag => {
        const csolution = new CSolution();
        await csolution.load(cSolFile);
        const parentId = parentTag === 'board' ? 'Vendor::Board:RevA' : 'Vendor::Device';
        csolution.getCbuildTop()!.setValue(parentTag, parentTag === 'device' ? `${parentId}:cm33` : parentId);
        const root = new CTreeItem('build');
        root.setValue(parentTag, 'Vendor::OtherHardware');
        const names = ['https://example.com/manual.pdf', 'https://example.com/manual.html', 'local.pdf', 'user.pdf'];
        const selectedPath = path.join(testDataHandler.tmpDir, 'selected.md');
        fsUtils.writeTextFile(selectedPath, 'Local document');
        for (const [index, name] of names.entries()) {
            const doc = docManager.file.ensureDoc(name, parentId, parentTag);
            doc.title = `Manual ${index + 1}`;
            if (name === names[0]) {
                doc.path = selectedPath;
                doc.mode = 'user';
                doc.error = 'Document unavailable';
            } else if (name === 'user.pdf') {
                doc.mode = 'user';
            }
        }
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const hardware = [...builder.createHardwareNodes(csolution, root).values()].find(item => item.getTag() === parentTag)!;
        expect(hardware.getFeatures()).toBe('docParent');
        expect(hardware.getTag()).toBe(parentTag);
        expect(hardware.getAttribute('hardwareName')).toBe(parentId);
        expect(hardware.getAttribute('docParentId')).toBeUndefined();
        expect(hardware.getAttribute('docParentTag')).toBeUndefined();
        const books = hardware.getChildren();
        expect(books.map(book => book.getAttribute('docName'))).toEqual(names);
        for (const book of books) {
            expect(book.getParent()).toBe(hardware);
            expect(book.getParent()?.getTag()).toBe(parentTag);
            expect(book.getParent()?.getAttribute('hardwareName')).toBe(parentId);
        }
        for (const book of books) {
            expect(book.getAttribute('docParentId')).toBe(parentId);
            expect(book.getAttribute('docParentTag')).toBe(parentTag);
        }
        expect(books.map(book => book.getAttribute('features'))).toEqual([
            'docFile;webDoc;pdfDoc;docNeedsManualAdd;userDoc', 'docFile;webLink', 'docFile', 'docFile;userDoc',
        ]);
        expect(books[0].getAttribute('docPath')).toBe(selectedPath);
        expect(books[0].getAttribute('resourcePath')).toBe(selectedPath);
        expect(books.map(book => book.getAttribute('iconPath'))).toEqual([undefined, undefined, undefined, undefined]);
        expect(books.map(book => book.getAttribute('docLocationType'))).toEqual(['W', 'H', 'L', 'L']);
        expect(books.map(book => book.getAttribute('docHasPath'))).toEqual(['1', '0', '0', '0']);
        expect(books[0].getAttribute('docError')).toBe('Document unavailable');
        expect(books[0].getAttribute('tooltip')).toBe(`\`${selectedPath}\`\n\nError: Document unavailable`);
        expect(books[1].getAttribute('tooltip')).toBe(`\`${names[1]}\``);
        expect(books.map(book => book.getAttribute('command'))).toEqual([
            undefined,
            'cmsis-csolution.openDocFile',
            'cmsis-csolution.openDocFile',
            'cmsis-csolution.openDocFile',
        ]);
    });

    it('keeps document actions out of the Command Palette and on the appropriate outline items', async () => {
        const manifest = new JsonFile(path.resolve('package.json'));
        expect(await manifest.load()).toBe(ETextFileResult.Success);
        expect(manifest.errors).toEqual([]);
        const { commands, menus } = (manifest.content as {
            contributes: {
                commands: { command: string; icon?: string; title: string }[];
                menus: {
                    commandPalette: { command: string; when?: string }[];
                    'view/item/context': { command: string; when: string; group: string }[];
                };
            };
        }).contributes;
        const actions = [
            { command: 'openDocFile', entries: [] },
            { command: 'addDocument', entries: [['inline@9', 'docParent'], ['contextMenu', 'docParent']] },
            { command: 'downloadDocument', entries: [['inline@9', 'docNeedsDownload'], ['contextMenu', 'pdfDoc']] },
            { command: 'importDocument', entries: [['inline@10', 'docNeedsManualAdd'], ['contextMenu', 'webDoc']] },
            { command: 'removeDocument', entries: [['inline@11', 'userDoc'], ['contextMenu', 'userDoc']] },
            { command: 'removeLocalCopy', entries: [['contextMenu', 'localCopy']] },
        ];
        for (const { command: id, entries } of actions) {
            const command = `cmsis-csolution.${id}`;
            expect(menus.commandPalette.filter(menu => menu.command === command)).toEqual([{ command, when: 'false' }]);
            expect(menus['view/item/context'].filter(menu => menu.command === command)).toEqual(
                entries.map(([group, feature]) => ({
                    command, group, when: `view == cmsis-csolution.outline && viewItem =~ /(^|;)${feature}(;|$)/`,
                })),
            );
        }
        const addIcon = commands.find(command => command.command === 'cmsis-csolution.addDocument')?.icon;
        expect(commands.find(command => command.command === 'cmsis-csolution.importDocument')).toMatchObject({
            title: 'Add document manually', icon: addIcon,
        });
    });

    it.each([undefined, 'user'] as const)('offers PDF downloads and imports from web references (mode: %s)', async mode => {
        const csolution = new CSolution();
        expect(await csolution.load(cSolFile)).toBe(ETextFileResult.Success);
        const parentId = csolution.getDeviceNameWithVendor();
        const names = ['https://example.com/manual.pdf', 'https://example.com/manual.html', 'local.pdf', '${CMSIS_PACK_ROOT}/manual.pdf'];
        for (const [index, name] of names.entries()) {
            const doc = docManager.file.ensureDoc(name, parentId, 'device');
            doc.title = `Manual ${index + 1}`;
            doc.mode = mode;
        }
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const books = builder.createHardwareNodes(csolution).get(parentId)!.getChildren();

        expect(books.map(book => book.getAttribute('docLocationType'))).toEqual(['W', 'H', 'L', 'P']);
        expect(books.map(book => (book.getAttribute('features') ?? '').split(';').includes('webDoc'))).toEqual([true, false, false, false]);
        expect(books.map(book => (book.getAttribute('features') ?? '').split(';').includes('webLink'))).toEqual([false, true, false, false]);
        const downloadable = books.filter(book => (book.getAttribute('features') ?? '').split(';').includes('pdfDoc'));
        const importable = books.filter(book => (book.getAttribute('features') ?? '').split(';').includes('webDoc'));
        expect(downloadable.map(book => book.getAttribute('docName'))).toEqual([names[0]]);
        expect(importable.map(book => book.getAttribute('docName'))).toEqual([names[0]]);
    });

    it('offers manual import only while a landing page request is pending', async () => {
        const csolution = new CSolution();
        expect(await csolution.load(cSolFile)).toBe(ETextFileResult.Success);
        const device = 'Vendor::Device';
        csolution.getCbuildTop()!.setValue('device', device);
        const name = 'https://example.com/login';
        const key = documentKey(device, 'device', name);
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const book = () => builder.createHardwareNodes(csolution).get(device)!.getChildren()
            .find(item => item.getAttribute('docName') === name)!;
        await docManager.addDocument({ device }, name);
        await docManager.requestDocument(key, { reason: 'Read the guide', prompt: false });
        expect(book().getAttribute('description')).toBe('Requested');
        expect(book().getAttribute('tooltip')).toContain('Read the guide');
        expect(book().getAttribute('features')).toContain('docNeedsManualAdd');
        await docManager.clearDocumentRequest(key);
        expect(book().getAttribute('features')).not.toContain('docNeedsManualAdd');
    });

    it('updates the inline actions after a failed download and a successful manual add', async () => {
        const csolution = new CSolution();
        expect(await csolution.load(cSolFile)).toBe(ETextFileResult.Success);
        const parentId = 'Vendor::Device';
        csolution.getCbuildTop()!.setValue('device', parentId);
        const name = 'https://example.com/remote.pdf';
        const key = documentKey(parentId, 'device', name);
        docManager.file.ensureDoc(name, parentId, 'device');
        expect(await docManager.file.save()).toBe(ETextFileResult.Success);
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const features = () => builder.createHardwareNodes(csolution).get(parentId)!.getChildren()
            .find(book => book.getAttribute('docName') === name)?.getAttribute('features')?.split(';');

        expect(features()).toEqual(['docFile', 'webDoc', 'pdfDoc', 'docNeedsDownload']);

        jest.spyOn(DocDownload.prototype, 'downloadDocument').mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
        await expect(docManager.downloadDocument(key)).rejects.toMatchObject({ error: { kind: 'timeout' } });
        expect(features()).toEqual(['docFile', 'webDoc', 'pdfDoc', 'docNeedsDownload']);

        jest.spyOn(DocDownload.prototype, 'downloadDocument').mockRejectedValueOnce(new Error('Download unavailable'));
        await expect(docManager.downloadDocument(key)).rejects.toThrow('Download unavailable');
        expect(features()).toEqual(['docFile', 'webDoc', 'pdfDoc', 'docNeedsManualAdd']);

        const source = path.join(testDataHandler.tmpDir, 'manual.pdf');
        fsUtils.writeTextFile(source, 'Local copy');
        await docManager.importDocument(key, source);
        expect(features()).toEqual(['docFile', 'webDoc', 'pdfDoc', 'localCopy']);
    });

    it.each(['managed', 'external'] as const)('shows Add document manually after a %s PDF is deleted and documents refresh', async storage => {
        const csolution = new CSolution();
        expect(await csolution.load(cSolFile)).toBe(ETextFileResult.Success);
        const parentId = 'Vendor::Device';
        csolution.getCbuildTop()!.setValue('device', parentId);
        const name = 'https://example.com/manual.pdf';
        const doc = docManager.file.ensureDoc(name, parentId, 'device');
        const localPath = storage === 'managed' ? doc.getDestinationPath() : path.join(testDataHandler.tmpDir, 'external.pdf');
        doc.path = localPath;
        fsUtils.writeTextFile(localPath, '%PDF-1.7');
        expect(await docManager.file.save()).toBe(ETextFileResult.Success);

        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const book = () => builder.createHardwareNodes(csolution).get(parentId)!.getChildren()
            .find(item => item.getAttribute('docName') === name)!;
        expect(book().getAttribute('features')).toBe(storage === 'managed' ? 'docFile;webDoc;pdfDoc;localCopy' : 'docFile;webDoc;pdfDoc');
        expect(book().getAttribute('docHasPath')).toBe('1');

        const changed = jest.fn();
        docManager.onDidChangeDocuments(changed);
        fsUtils.deleteFileIfExists(localPath);
        await docManager.refreshDocuments(localPath);

        expect(changed).toHaveBeenCalledWith({ documents: [documentKey(parentId, 'device', name)] });
        const refreshed = book();
        expect(refreshed.getAttribute('features')).toBe('docFile;webDoc;pdfDoc;docNeedsManualAdd');
        expect(refreshed.getAttribute('docHasPath')).toBe('0');
        expect(refreshed.getAttribute('docPath')).toBe(name);
        expect(refreshed.getAttribute('docError')).toBe('File not exists');
        expect(docManager.file.getDoc(name, parentId, 'device')).toEqual(expect.objectContaining({ path: localPath }));
        expect(await docManager.getDocuments({ device: parentId })).toContainEqual(expect.objectContaining({
            name, error: expect.objectContaining({ kind: 'missing-file' }),
        }));

        fsUtils.writeTextFile(localPath, '%PDF-1.7');
        await docManager.refreshDocuments(localPath);
        expect(book().getAttribute('features')).toBe(storage === 'managed' ? 'docFile;webDoc;pdfDoc;localCopy' : 'docFile;webDoc;pdfDoc');
        expect(book().getAttribute('docError')).toBeUndefined();
    });

    it('offers inline manual add for a W non-PDF error and excludes H errors', async () => {
        const csolution = new CSolution();
        expect(await csolution.load(cSolFile)).toBe(ETextFileResult.Success);
        const parentId = csolution.getDeviceNameWithVendor();
        const names = ['https://example.com/manual.md', 'https://example.com/manual.html'];
        for (const [index, name] of names.entries()) {
            const doc = docManager.file.ensureDoc(name, parentId, 'device');
            doc.title = `Manual ${index + 1}`;
            doc.error = 'Document unavailable';
        }
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const books = builder.createHardwareNodes(csolution).get(parentId)!.getChildren();
        expect(books.map(book => book.getAttribute('features'))).toEqual(['docFile;webDoc;docNeedsManualAdd', 'docFile;webLink']);
    });

    it.each(['board', 'device'] as const)('exposes Remove Local Copy only for an existing managed W file under a %s', async parentTag => {
        const csolution = new CSolution();
        await csolution.load(cSolFile);
        const parentId = `Vendor::${parentTag}`;
        csolution.getCbuildTop()!.setValue(parentTag, parentId);
        const source = path.join(testDataHandler.tmpDir, 'source.pdf');
        fsUtils.writeTextFile(source, 'Original');
        const names = [
            'https://example.com/local-copy.pdf', 'https://example.com/remote.pdf', 'https://example.com/missing.pdf',
            'https://example.com/online.html', 'local.pdf', '${CMSIS_PACK_ROOT}/manual.pdf',
            'https://example.com/user.pdf', 'https://example.com/external.pdf',
        ];
        for (const [index, name] of names.entries()) {
            const doc = docManager.file.ensureDoc(name, parentId, parentTag);
            if (index === 0 || index === 2 || index === 6) {
                doc.path = doc.getDestinationPath();
                if (index !== 2) {
                    fsUtils.writeTextFile(doc.path, 'Local copy');
                }
            } else if (index > 2) {
                doc.path = source;
            }
            if (index === 6) {
                doc.mode = 'user';
            }
        }
        expect(await docManager.file.save()).toBe(ETextFileResult.Success);
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const removableNames = () => builder.createHardwareNodes(csolution).get(parentId)!.getChildren()
            .filter(book => (book.getAttribute('features') ?? '').split(';').includes('localCopy'))
            .map(book => book.getAttribute('docName'));

        expect(removableNames()).toEqual([names[0], names[6]]);

        expect(await docManager.removeLocalCopy(documentKey(parentId, parentTag, names[0]))).toBe(true);

        expect(removableNames()).toEqual([names[6]]);
        const book = builder.createHardwareNodes(csolution).get(parentId)!.getChildren().find(book => book.getAttribute('docName') === names[0]);
        expect(book?.getAttribute('docHasPath')).toBe('0');
        expect(book?.getAttribute('docPath')).toBe(names[0]);
    });

    it.each([undefined, 'user'] as const)('shows the owning pack only for non-user pack documents (mode: %s)', async mode => {
        const csolution = new CSolution();
        await csolution.load(cSolFile);
        const parentId = csolution.getDeviceNameWithVendor();
        const packId = 'Vendor::Documentation@1.2.3';
        docManager.file.ensureParent(parentId, 'device', packId);
        const name = '${CMSIS_PACK_ROOT}/Vendor/Documentation/1.2.3/manual.pdf';
        const doc = docManager.file.ensureDoc(name, parentId, 'device');
        doc.path = path.join(testDataHandler.tmpDir, 'manual.pdf');
        doc.mode = mode;
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);
        const book = builder.createHardwareNodes(csolution).get(parentId)!.getChildren()[0];

        expect(book.getAttribute('resourcePath')).toBe(doc.path);
        expect(book.getAttribute('iconPath')).toBeUndefined();
        expect(book.getAttribute('docLocationType')).toBe('P');
        expect(book.getAttribute('tooltip')).toBe(mode === 'user' ? `\`${doc.path}\`` : `\`${doc.path}\`\n\nFrom pack: \`${packId}\``);

        docManager.file.getDocParent(parentId, 'device')!.item!.setValue('pack', undefined);
        const bookWithoutPack = builder.createHardwareNodes(csolution).get(parentId)!.getChildren()[0];
        expect(bookWithoutPack.getAttribute('tooltip')).toBe(`\`${doc.path}\``);
    });

    it.each(['Vendor::Device', 'Device'])('shows %s inventory without a supplied build tree', async parentId => {
        const csolution = new CSolution();
        expect(await csolution.load(cSolFile)).toBe(ETextFileResult.Success);
        const cbuild = csolution.getCbuildTop()!;
        const name = 'https://example.com/manual.pdf';
        docManager.file.ensureDoc(name, parentId, 'device').title = 'Device manual';
        const inventory = docManager.file.stringify();
        const addBooks = jest.spyOn(docManager, 'addBooks');
        const builder = new HardwareItemBuilder(csolution, undefined, docManager);

        for (const deviceId of [parentId, `${parentId}:cm33`, `${parentId}:cm0plus`]) {
            cbuild.setValue('device', deviceId);
            const hardware = builder.createHardwareNodes(csolution).get(parentId)!;

            expect(hardware.getTag()).toBe('device');
            expect(hardware.getAttribute('hardwareName')).toBe(parentId);
            expect(hardware.getAttribute('label')).toBe(`Device: ${parentId}`);
            const books = hardware.getChildren();
            expect(books.map(book => book.getAttribute('docName'))).toEqual([name]);
            expect(books[0].getParent()).toBe(hardware);
        }
        expect(addBooks).not.toHaveBeenCalled();
        expect(docManager.file.stringify()).toBe(inventory);
    });

    it('create dbgconf file node', async () => {
        const cbuildContent = `
            build:
              dbgconf:
                - file: .cmsis/Hello+CS300.dbgconf
                  version: 0.0.0`;

        const root = parseYamlToCTreeItem(cbuildContent);
        const topChild = root?.getChild();
        root!.rootFileName = cSolFile;

        const csolution = new CSolution();
        const loadResult = await csolution.load(cSolFile);
        expect(loadResult).toEqual(ETextFileResult.Success);

        const want = 'Hello+CS300.dbgconf';
        const hwItemBuilder = new HardwareItemBuilder(csolution, undefined, docManager);
        const hwNodes = hwItemBuilder.createHardwareNodes(csolution, topChild as CTreeItem);
        const node = hwNodes.get('STM32U585AIIx');

        let got: string = '';
        const children = node?.getChildren();
        if (children) {
            const device = children[0];
            got = device.getAttribute('label') ?? '';
        }
        expect(got).toEqual(want);
    });

    it('sets merge attributes on dbgconf node using addMergeFeature', async () => {
        const cbuildContent = `
                        build:
                            dbgconf:
                                - file: .cmsis/Hello+CS300.dbgconf
                                  update: .cmsis/Hello+CS300.dbgconf.update@1.0.0
                                  base: .cmsis/Hello+CS300.dbgconf.base@0.0.1
                                  status: update suggested
                                  version: 0.0.1`;

        const root = parseYamlToCTreeItem(cbuildContent);
        const topChild = root?.getChild();
        root!.rootFileName = cSolFile;

        const csolution = new CSolution();
        const loadResult = await csolution.load(cSolFile);
        expect(loadResult).toEqual(ETextFileResult.Success);

        const hwItemBuilder = new HardwareItemBuilder(csolution, undefined, docManager);
        const hwNodes = hwItemBuilder.createHardwareNodes(csolution, topChild as CTreeItem);
        const node = hwNodes.get('STM32U585AIIx');

        // find dbgConfFile child node
        const children = node?.getChildren();
        expect(children).toBeDefined();
        const device = children?.[0];

        // check merge attributes set by addMergeFeature
        const local = device?.getAttribute('resourcePath');
        const gotLocal = local ? path.basename(local) : '';
        const wantLocal = 'Hello+CS300.dbgconf';
        expect(gotLocal).toEqual(wantLocal);
    });

});
