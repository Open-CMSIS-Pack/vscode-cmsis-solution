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
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { pathToFileURL, URL } from 'node:url';
import { JsonFile } from '@open-cmsis-pack/cmsis-common/json-file';
import { ETextFileResult, TextFile } from '@open-cmsis-pack/cmsis-common/text-file';
import { DocManager } from './doc-manager';
import { DocsYamlFile } from './docs-yaml-file';
import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { TestDataHandler } from '../__test__/test-data';
import { textFileSystemFactory } from '../__test__/text-file-system';
import { ArmDoc, armDocName } from './arm-docs';
import { DocDownload } from './doc-download';
import { documentKey } from './document-info';
import * as fsUtils from '../utils/fs-utils';

describe('DocManager solution inventory', () => {
    const testData = new TestDataHandler();

    afterAll(() => testData.dispose());

    it('reopens and removes a Windows-created solution document using its original storage key', async () => {
        const manager = new DocManager();
        try {
            const solutionPath = path.join(testData.tmpDir, 'WindowsExample.csolution.yml');
            const cmsisDir = path.join(testData.tmpDir, '.cmsis');
            const folder = path.join(cmsisDir, 'docs', 'WindowsExample', 'reference.manual-b7fa31fa23b838b17636024f7757739f');
            const copy = path.join(folder, 'reference.manual.pdf');
            fsUtils.writeTextFile(copy, 'Managed copy');

            const parent = { solution: 'active' } as const;
            const name = 'C:\\Users\\Engineer\\Long Documents\\reference.manual.pdf';
            const inventory = new DocsYamlFile(path.join(cmsisDir, 'WindowsExample.docs.yml'));
            const doc = inventory.ensureDoc(name, 'active', 'solution');
            doc.mode = 'user';
            doc.sourceId = 'home/Long Documents/reference.manual.pdf';
            doc.path = copy;
            expect(await inventory.save()).toBe(ETextFileResult.Success);

            await manager.setActiveSolution(solutionPath);
            expect(await manager.getDocuments(parent)).toMatchObject([{ parent, name, folder, path: copy }]);
            expect(await manager.removeDocument({ parent, name })).toBe(true);
            expect(await manager.getDocuments(parent)).toEqual([]);
            expect(fsUtils.fileExists(folder)).toBe(false);
        } finally {
            manager.dispose();
        }
    });

    it('restores a managed copy and its registration when saving the removal fails', async () => {
        const fileSystem = textFileSystemFactory();
        TextFile.setFileSystem(fileSystem);
        const manager = new DocManager();
        try {
            const solutionPath = path.join(testData.tmpDir, 'Example.csolution.yml');
            const source = path.join(testData.tmpDir, 'manual.pdf');
            fsUtils.writeTextFile(source, 'Original');
            await manager.setActiveSolution(solutionPath);
            const parent = { solution: 'active' } as const;
            const added = await manager.addDocument(parent, source);
            fsUtils.writeTextFile(path.join(added.indexDir!, 'companion.txt'), 'Companion');
            fileSystem.write.mockImplementationOnce(() => { throw new Error('Access denied'); });
            const key = { parent, name: added.name };
            const changed = jest.fn();
            manager.onDidChangeDocuments(changed);

            await expect(manager.removeDocument(key)).rejects.toThrow('Access denied');

            expect(readFileSync(added.path!, 'utf8')).toBe('Original');
            expect(readFileSync(path.join(added.indexDir!, 'companion.txt'), 'utf8')).toBe('Companion');
            expect(await manager.getDocuments(parent)).toMatchObject([{ ...key, path: added.path }]);
            expect(changed).not.toHaveBeenCalled();
            expect(await manager.removeDocument(key)).toBe(true);
            expect(fsUtils.fileExists(added.indexDir)).toBe(false);
            expect(readFileSync(source, 'utf8')).toBe('Original');
        } finally {
            manager.dispose();
            TextFile.setFileSystem();
        }
    });
});

describe('DocManager catalog registration', () => {
    const testData = new TestDataHandler();
    let manager: DocManager;

    beforeEach(async () => {
        manager = new DocManager(path.join(__dirname, 'arm-docs.json'));
        await manager.initialize(testData.tmpDir);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        manager.dispose();
        testData.rmTmpDir();
    });

    it('writes every catalog entry once to the shared owner during initialization', async () => {
        const catalog = new JsonFile(path.join(__dirname, 'arm-docs.json'));
        expect(await catalog.load()).toBe(ETextFileResult.Success);
        const reloaded = new DocsYamlFile(manager.file.fileName);
        expect(await reloaded.load()).toBe(ETextFileResult.Success);
        const entries = (catalog.content as { docs: ArmDoc[] }).docs;
        const books = reloaded.getDocs('arm-docs', 'common');
        expect(books.map(doc => ({
            name: doc.name,
            title: doc.title,
            category: doc.category,
            id: doc.id,
            version: doc.version,
            format: doc.format,
            metadataUrl: doc.metadataUrl,
        }))).toEqual(entries.map(entry => ({
            name: armDocName(entry),
            title: entry.title,
            category: entry.kind,
            id: entry.docId,
            version: entry.version,
            format: entry.format,
            metadataUrl: `https://documentation-service.arm.com/documentation/${entry.docId}/${entry.version}`,
        })));
        expect(new Set(books.map(doc => doc.name)).size).toBe(entries.length);
        expect(reloaded.getDocParents('common')).toHaveLength(1);
    });

    it.each([undefined, 'missing.pdf'])('discovers an existing Arm download when the stored path is %s', async storedPath => {
        const doc = manager.file.getDocs('arm-docs', 'common')[0];
        const destination = doc.getDestinationPath();
        doc.path = storedPath === undefined ? undefined : path.join(testData.tmpDir, storedPath);
        doc.error = 'Download failed';
        expect(await manager.file.save()).toBe(ETextFileResult.Success);
        fsUtils.writeTextFile(destination, '%PDF-1.7');

        expect(await manager.initialize(testData.tmpDir)).toBe(ETextFileResult.Success);

        const reloaded = new DocsYamlFile(manager.file.fileName);
        expect(await reloaded.load()).toBe(ETextFileResult.Success);
        expect(reloaded.getDoc(doc.name, 'arm-docs', 'common')).toEqual(expect.objectContaining({
            path: destination, error: undefined,
        }));
    });

    it('preserves a valid custom Arm path and unrelated error even when the default download exists', async () => {
        const doc = manager.file.getDocs('arm-docs', 'common')[0];
        const customPath = path.join(testData.tmpDir, 'selected.pdf');
        fsUtils.writeTextFile(customPath, '%PDF-1.7');
        fsUtils.writeTextFile(doc.getDestinationPath(), '%PDF-1.7');
        doc.path = customPath;
        doc.error = 'Previous download failed';
        expect(await manager.file.save()).toBe(ETextFileResult.Success);

        await manager.initialize(testData.tmpDir);

        const reloaded = new DocsYamlFile(manager.file.fileName);
        expect(await reloaded.load()).toBe(ETextFileResult.Success);
        expect(reloaded.getDoc(doc.name, 'arm-docs', 'common')).toEqual(expect.objectContaining({
            path: customPath, error: 'Previous download failed',
        }));
    });

    it.each(['common', 'board', 'device'])('validates all %s document paths and clears only recovered missing-file errors', async parentTag => {
        const parentId = parentTag === 'common' ? 'arm-docs' : `Vendor::${parentTag}`;
        const name = 'https://example.com/manual.pdf';
        const missingPath = path.join(testData.tmpDir, 'missing.pdf');
        const existingPath = path.join(testData.tmpDir, 'existing.pdf');
        fsUtils.writeTextFile(existingPath, '%PDF-1.7');
        const missing = manager.file.ensureDoc(name, parentId, parentTag);
        missing.path = missingPath;
        missing.mode = 'user';
        missing.error = 'Download failed';
        const existing = manager.file.ensureDoc('existing.pdf', parentId, parentTag);
        existing.path = existingPath;
        existing.error = 'Unrelated error';
        const noPath = manager.file.ensureDoc('https://example.com/online.html', parentId, parentTag);
        const noPathError = manager.file.ensureDoc('https://example.com/failed.pdf', parentId, parentTag);
        noPathError.error = 'HTTP 404';
        expect(await manager.file.save()).toBe(ETextFileResult.Success);

        expect(await manager.initialize(testData.tmpDir)).toBe(ETextFileResult.Success);

        const reloaded = new DocsYamlFile(manager.file.fileName);
        expect(await reloaded.load()).toBe(ETextFileResult.Success);
        expect(reloaded.getDoc(name, parentId, parentTag)).toEqual(expect.objectContaining({
            path: missingPath, error: 'File not exists', mode: 'user',
        }));
        expect(reloaded.getDoc(existing.name, parentId, parentTag)).toEqual(expect.objectContaining({
            path: existingPath, error: 'Unrelated error',
        }));
        expect(reloaded.getDoc(noPath.name, parentId, parentTag)).toEqual(expect.objectContaining({
            path: undefined, error: undefined,
        }));
        expect(reloaded.getDoc(noPathError.name, parentId, parentTag)).toEqual(expect.objectContaining({
            path: undefined, error: 'HTTP 404',
        }));

        fsUtils.writeTextFile(missingPath, '%PDF-1.7');
        expect(await manager.initialize(testData.tmpDir)).toBe(ETextFileResult.Success);

        expect(await reloaded.load()).toBe(ETextFileResult.Success);
        expect(reloaded.getDoc(name, parentId, parentTag)).toEqual(expect.objectContaining({
            path: missingPath, error: undefined, mode: 'user',
        }));
        expect(reloaded.getDoc(existing.name, parentId, parentTag)?.error).toBe('Unrelated error');
    });
});

describe('DocManager', () => {
    const testData = new TestDataHandler();
    const boardId = 'Vendor::Board';
    const deviceId = 'Vendor::Device';
    const webName = 'https://example.com/manual.pdf';
    let manager: DocManager;

    const createBuild = (content: Record<string, unknown>): CTreeItem => {
        const build = new CTreeItem('build').fromObject(content);
        build.rootFileName = path.join(testData.tmpDir, 'example.cbuild.yml');
        return build;
    };

    beforeEach(async () => {
        manager = new DocManager(path.join(__dirname, 'arm-docs.json'));
        expect(await manager.initialize(testData.tmpDir)).toBe(ETextFileResult.Success);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        manager.dispose();
        testData.rmTmpDir();
    });

    it('imports device and board books with their metadata and resolved local paths', async () => {
        const boardPath = path.join(testData.tmpDir, 'board.pdf');
        const devicePath = path.join(testData.tmpDir, 'manuals', 'device.pdf');
        const build = createBuild({
            device: `${deviceId}:CPU0`,
            'device-pack': 'Vendor::DevicePack@1.0.0',
            board: boardId,
            'board-pack': 'Vendor::BoardPack@2.0.0',
            'device-books': [
                { name: path.join('manuals', 'device.pdf'), title: 'Device manual', category: 'reference' },
                { name: webName, title: 'Online manual' },
                { title: 'Missing name' },
            ],
            'board-books': [{ name: pathToFileURL(boardPath).href, title: 'Board manual' }],
        });

        await manager.addBooks(build);

        expect(manager.file.getDocs(deviceId, 'device')).toEqual([
            expect.objectContaining({ name: devicePath, path: devicePath, title: 'Device manual', category: 'reference', mode: undefined }),
            expect.objectContaining({ name: webName, path: undefined, title: 'Online manual', mode: undefined }),
        ]);
        expect(manager.getBooks(boardId, 'board')).toEqual([
            expect.objectContaining({ name: boardPath, path: boardPath, title: 'Board manual' }),
        ]);
        expect(manager.file.getDocParent(deviceId, 'device')?.packId).toBe('Vendor::DevicePack@1.0.0');
        expect(manager.file.getDocParent(boardId, 'board')?.packId).toBe('Vendor::BoardPack@2.0.0');
        expect(build.getGrandChildren('device-books')[0].getValue('name')).toBe(path.join('manuals', 'device.pdf'));
    });

    it('ignores build books whose hardware parent is missing', async () => {
        await manager.addBooks(createBuild({
            'device-books': [{ name: webName }],
            'board-books': [{ name: webName }],
        }));
        await manager.addBooks(createBuild({
            board: boardId,
            'board-books': [{ name: webName }],
            'device-books': [{ name: 'https://example.com/device.pdf' }],
        }));

        expect(manager.file.getDocParents('device')).toEqual([]);
        expect(manager.getBooks(boardId, 'board').map(doc => doc.name)).toEqual([webName]);
    });

    it('reuses imported books without replacing their stored metadata or adding duplicates', async () => {
        const name = path.join(testData.tmpDir, 'manual.pdf');
        const build = createBuild({
            board: boardId,
            'board-books': [{ name: 'manual.pdf', title: 'Original title', category: 'reference' }],
        });
        await manager.addBooks(build);
        const doc = manager.file.getDoc(name, boardId, 'board')!;
        doc.title = 'Stored title';
        doc.error = 'Stored error';
        expect(await manager.file.save()).toBe(ETextFileResult.Success);
        build.getGrandChildren('board-books')[0].setValue('title', 'Replacement title');

        await manager.addBooks(build);
        await manager.addBooks(build);

        expect(manager.getBooks(boardId, 'board')).toEqual([
            expect.objectContaining({ name, title: 'Stored title', category: 'reference', error: 'Stored error' }),
        ]);
    });

    it.each(['Vendor::Device', 'Device'])('shares device books across processors of %s', async parentId => {
        for (const processor of ['CPU0', 'CPU1']) {
            await manager.addBooks(createBuild({
                device: `${parentId}:${processor}`,
                'device-books': [{ name: `https://example.com/${processor}.pdf` }],
            }));
        }

        expect(manager.file.getDocParents('device').map(parent => parent.id)).toEqual([parentId]);
        expect(manager.getBooks(parentId, 'device').map(doc => doc.name)).toEqual([
            'https://example.com/CPU0.pdf',
            'https://example.com/CPU1.pdf',
            'https://developer.arm.com/documentation/ihi0029/latest',
        ]);
    });

    it('combines device books with stored Arm references but leaves board books separate', async () => {
        const build = createBuild({
            device: deviceId,
            board: boardId,
            processor: { core: 'Cortex-M4' },
            'device-books': [{ name: webName }],
            'board-books': [{ name: 'https://example.com/board.pdf' }],
        });
        await manager.addBooks(build);

        const armBooks = manager.getArmBooks(build);
        expect(armBooks).toContainEqual(expect.objectContaining({
            id: 'ddi0439',
            name: 'https://developer.arm.com/documentation/ddi0439/b',
            metadataUrl: 'https://documentation-service.arm.com/documentation/ddi0439/b',
        }));
        expect(armBooks.map(doc => doc.item)).toEqual(armBooks.map(doc => manager.file.getDoc(doc.name, 'arm-docs', 'common')?.item));
        expect(manager.getBooks(deviceId, 'device', build).map(doc => doc.name)).toEqual([webName, ...armBooks.map(doc => doc.name)]);
        expect(manager.getBooks(boardId, 'board', build).map(doc => doc.name)).toEqual(['https://example.com/board.pdf']);
        expect(manager.getArmBooks().map(doc => doc.id)).toEqual(['ihi0029']);
    });

    it('keeps equally titled pack and Arm references visible regardless of download state', async () => {
        const build = createBuild({
            device: deviceId,
            'device-pack': 'Vendor::DevicePack@1.0.0',
            'device-books': [{ name: webName, title: ' arm  coresight architecture specification v3.0 ' }],
        });
        await manager.addBooks(build);
        const arm = manager.getArmBooks().find(book => book.id === 'ihi0029')!;
        const destination = arm.getDestinationPath();
        arm.path = destination;
        expect(await manager.file.save()).toBe(ETextFileResult.Success);

        const names = [webName, arm.name];
        expect(manager.getBooks(deviceId, 'device').map(book => book.name)).toEqual(names);
        expect((await manager.getDocuments({ device: deviceId })).map(book => book.name)).toEqual(names);

        fsUtils.writeTextFile(destination, '%PDF-1.7');

        expect(manager.getBooks(deviceId, 'device').map(book => book.name)).toEqual(names);
        expect((await manager.getDocuments({ device: deviceId })).map(book => book.name)).toEqual(names);
        expect(manager.file.getDoc(webName, deviceId, 'device')).toBeDefined();
        expect(await manager.removeLocalCopy(documentKey('arm-docs', 'common', arm.name))).toBe(true);
        expect(manager.getBooks(deviceId, 'device').map(book => book.name)).toEqual(names);
    });

    it('combines equal URLs and normalized paths across parents without removing the source records', async () => {
        const source = path.join(testData.tmpDir, 'guide.pdf');
        fsUtils.writeTextFile(source, 'Same file');
        await manager.addBooks(createBuild({
            board: boardId, device: deviceId,
            'board-books': [{ name: webName, title: 'Board' }, { name: pathToFileURL(source).href, title: 'Reference' }],
            'device-books': [{ name: webName, title: 'Device' }, { name: source, title: 'Guide' }],
        }));
        const selected = await manager.getDocuments({ board: boardId, device: deviceId });
        expect(selected.filter(book => !book.arm).map(book => book.name)).toEqual([webName, source]);
        expect(manager.file.getDocs(boardId, 'board')).toHaveLength(2);
        expect(manager.file.getDocs(deviceId, 'device')).toHaveLength(2);
        await manager.importDocument(documentKey(boardId, 'board', webName), source);
        const updated = await manager.getDocuments({ board: boardId, device: deviceId });
        expect(updated.filter(book => book.name === webName).map(book => book.title)).toEqual(['Board']);
    });

    it.each([
        { kind: 'device', parentId: deviceId, owning: 'DFP', other: 'BSP' },
        { kind: 'board', parentId: boardId, owning: 'BSP', other: 'DFP' },
    ] as const)('keeps distinct $kind paths with identical titles', async ({ kind, parentId, owning, other }) => {
        const packRoot = path.join(testData.tmpDir, 'packs');
        jest.replaceProperty(process, 'env', { ...process.env, CMSIS_PACK_ROOT: packRoot });
        const otherPdf = path.join(packRoot, 'Vendor', other, '1.0.0', 'manual.pdf');
        const owningPdf = path.join(packRoot, 'Vendor', owning, '1.0.0', 'manual.PDF');
        fsUtils.writeTextFile(otherPdf, '%PDF-1.7');
        fsUtils.writeTextFile(owningPdf, '%PDF-1.7');
        await manager.addBooks(createBuild({
            [kind]: parentId,
            [`${kind}-pack`]: `Vendor::${owning}@1.0.0`,
            [`${kind}-books`]: [{ name: otherPdf, title: 'Manual' }, { name: owningPdf, title: 'Manual' }],
        }));

        const expected = [otherPdf, owningPdf];
        expect(manager.getBooks(parentId, kind).filter(book => book.parentTag === kind).map(book => book.name)).toEqual(expected);
        expect((await manager.getDocuments({ [kind]: parentId })).filter(book => book.title === 'Manual').map(book => book.name)).toEqual(expected);

        fsUtils.deleteFileIfExists(owningPdf);

        expect(manager.getBooks(parentId, kind).filter(book => book.parentTag === kind).map(book => book.name)).toEqual(expected);
    });

    it.each(['relative path', 'file URL'])('copies a user book from a %s and persists its managed path', async inputType => {
        const source = path.join(testData.tmpDir, 'books', 'user.pdf');
        fsUtils.writeTextFile(source, 'User document');
        const input = inputType === 'file URL' ? pathToFileURL(source).href : path.relative(process.cwd(), source);

        const doc = await manager.addDocument({ device: `${deviceId}:CPU0` }, input, { title: 'User manual', category: 'reference' });

        const destination = path.join(doc.indexDir!, 'user.pdf');
        expect(doc).toEqual(expect.objectContaining({ name: source, path: destination, title: 'User manual', category: 'reference', mode: 'user' }));
        expect(readFileSync(source, 'utf8')).toBe('User document');
        expect(readFileSync(destination, 'utf8')).toBe('User document');
        const stored = new DocsYamlFile(manager.file.fileName);
        expect(await stored.load()).toBe(ETextFileResult.Success);
        expect(stored.getDoc(source, deviceId, 'device')?.path).toBe(destination);
    });

    it('keeps identical files at different paths separate even with the same title and filename', async () => {
        const parent = { board: boardId };
        const sources = ['first', 'second'].map(folder => path.join(testData.tmpDir, folder, 'manual.pdf'));
        const confirm = jest.fn();
        for (const source of sources) {
            fsUtils.writeTextFile(source, 'Same bytes');
            await manager.addDocument(parent, source, { title: 'Manual' }, confirm);
        }
        expect(confirm).not.toHaveBeenCalled();
        const manuals = (await manager.getDocuments(parent)).filter(doc => doc.title === 'Manual');
        expect(manuals.map(doc => doc.name)).toEqual(sources);
        expect(manuals[0].folder).not.toBe(manuals[1].folder);
        const renamed = await manager.addDocument(parent, pathToFileURL(sources[0]).href, { title: 'Renamed' });
        expect(renamed.indexDir).toBe(manuals[0].folder);
        expect(manager.file.getDocs(boardId, 'board')).toHaveLength(2);
        await manager.removeDocument(manuals[1]);
        expect(readFileSync(manuals[0].path!, 'utf8')).toBe('Same bytes');
    });

    it.each([false, true])('confirms replacing a managed copy from the same source, approved: %s', async approved => {
        const source = path.join(testData.tmpDir, 'old', 'manual.pdf');
        fsUtils.writeTextFile(source, 'Original document');
        const original = await manager.addDocument({ board: boardId }, source, { title: 'Original title', category: 'reference' });
        const other = await manager.addDocument({ device: deviceId }, source, { title: 'Device manual' });
        fsUtils.writeTextFile(source, 'Replacement document');
        const destination = original!.path!;
        const before = manager.file.stringify();
        const changed = jest.fn();
        manager.onDidChangeDocuments(changed);
        const confirm = jest.fn().mockResolvedValue(approved);

        const result = manager.addDocument({ board: boardId }, source, { title: 'New title', category: 'other' }, confirm);

        if (approved) {
            await result;
        } else {
            await expect(result).rejects.toMatchObject({ error: { kind: 'cancelled' } });
        }
        expect(confirm).toHaveBeenCalledWith([destination]);
        expect(changed).toHaveBeenCalledTimes(approved ? 1 : 0);
        expect(manager.getBooks(boardId, 'board')).toEqual([expect.objectContaining({
            name: source, path: destination, title: approved ? 'New title' : 'Original title', category: approved ? 'other' : 'reference', mode: 'user',
        })]);
        expect(readFileSync(destination, 'utf8')).toBe(approved ? 'Replacement document' : 'Original document');
        expect(readFileSync(other!.path!, 'utf8')).toBe('Original document');
        expect(readFileSync(source, 'utf8')).toBe('Replacement document');
        if (!approved) {
            expect(manager.file.stringify()).toBe(before);
        }
    });

    it.each([
        { name: webName, format: 'pdf', locationType: 'W' },
        { name: 'https://example.com/manual', format: 'pdf', locationType: 'W' },
    ])('imports only the selected $locationType reference while retaining its identity and metadata', async ({ name, format, locationType }) => {
        await manager.addBooks(createBuild({
            board: boardId, device: deviceId,
            'board-books': [{ name, title: 'Board manual', category: 'reference' }],
            'device-books': [{ name, title: 'Device manual' }],
        }));
        const doc = manager.file.getDoc(name, boardId, 'board')!;
        doc.id = 'manual';
        doc.version = '1';
        doc.format = format;
        doc.metadataUrl = 'https://example.com/metadata';
        doc.error = 'Download failed';
        await manager.file.save();
        const source = path.join(testData.tmpDir, 'replacement.pdf');
        fsUtils.writeTextFile(source, 'Imported document');
        const changed = jest.fn();
        manager.onDidChangeDocuments(changed);

        expect(await manager.importDocument(documentKey(boardId, 'board', name), pathToFileURL(source).href)).toHaveProperty('path');

        const stored = new DocsYamlFile(manager.file.fileName);
        expect(await stored.load()).toBe(ETextFileResult.Success);
        const destination = doc.getDestinationPath();
        expect(stored.getDoc(name, boardId, 'board')).toEqual(expect.objectContaining({
            name, title: 'Board manual', category: 'reference', id: 'manual', version: '1', format, locationType,
            metadataUrl: 'https://example.com/metadata', mode: undefined, path: destination, error: undefined,
        }));
        expect(stored.getDoc(name, deviceId, 'device')?.path).toBeUndefined();
        expect(readFileSync(destination, 'utf8')).toBe('Imported document');
        expect(readFileSync(source, 'utf8')).toBe('Imported document');
        expect(changed).toHaveBeenCalledTimes(1);
    });

    it.each(['add', 'import'])('avoids self-copying during %s', async operation => {
        const doc = manager.file.ensureDoc(webName, boardId, 'board');
        await manager.file.save();
        const destination = doc.getDestinationPath();
        fsUtils.writeTextFile(destination, 'Existing document');
        doc.path = destination;
        await manager.file.save();
        const confirm = jest.fn();
        const copy = jest.spyOn(fsUtils, 'copyFile');

        if (operation === 'add') {
            expect(await manager.addDocument({ board: boardId }, destination, { title: 'Manual' }, confirm)).toEqual(expect.objectContaining({ path: destination }));
        } else {
            expect(await manager.importDocument(documentKey(boardId, 'board', webName), destination, {}, confirm)).toHaveProperty('path');
        }
        expect(confirm).not.toHaveBeenCalled();
        expect(copy).not.toHaveBeenCalled();
        expect(readFileSync(destination, 'utf8')).toBe('Existing document');
    });

    it.each(['missing', 'directory'])('rejects a %s source without adding an inventory entry', async sourceType => {
        const source = sourceType === 'directory' ? testData.tmpDir : path.join(testData.tmpDir, 'missing.pdf');
        const before = manager.file.stringify();
        await expect(manager.addDocument({ board: boardId }, source)).rejects.toMatchObject({ error: { kind: 'missing-file' } });
        expect(manager.file.stringify()).toBe(before);
    });

    it('reports a copy failure without updating the inventory', async () => {
        const doc = manager.file.ensureDoc(webName, boardId, 'board');
        doc.path = path.join(testData.tmpDir, 'legacy.pdf');
        doc.error = 'Previous error';
        await manager.file.save();
        const destination = doc.getDestinationPath();
        const source = path.join(testData.tmpDir, 'source.pdf');
        fsUtils.writeTextFile(source, 'Replacement document');
        fsUtils.writeTextFile(destination, 'Original document');
        const before = manager.file.stringify();
        const changed = jest.fn();
        manager.onDidChangeDocuments(changed);
        jest.spyOn(fsUtils, 'copyFile').mockImplementationOnce(() => { throw new Error('Copy failed'); });
        await expect(manager.importDocument(documentKey(boardId, 'board', webName), source, { overwrite: true })).rejects.toThrow('Copy failed');
        expect(manager.file.stringify()).toBe(before);
        expect(changed).not.toHaveBeenCalled();
    });

    it.each([false, true])('confirms an existing download destination before changing state, approved: %s', async approved => {
        manager.dispose();
        const downloader = new DocDownload();
        const download = jest.spyOn(downloader, 'downloadDocument').mockResolvedValue(undefined);
        manager = new DocManager(path.join(__dirname, 'arm-docs.json'), downloader);
        await manager.initialize(testData.tmpDir);
        const doc = manager.file.ensureDoc(webName, boardId, 'board');
        const destination = doc.getDestinationPath();
        fsUtils.writeTextFile(destination, 'Original document');
        doc!.path = path.join(testData.tmpDir, 'previous.pdf');
        doc!.error = 'Previous error';
        await manager.file.save();
        const before = manager.file.stringify();
        const changed = jest.fn();
        manager.onDidChangeDocuments(changed);
        const confirm = jest.fn().mockResolvedValue(approved);

        const result = manager.downloadDocument(documentKey(boardId, 'board', webName), {}, confirm);
        if (approved) {
            await result;
        } else {
            await expect(result).rejects.toMatchObject({ error: { kind: 'cancelled' } });
        }

        expect(confirm).toHaveBeenCalledWith([destination]);
        expect(download).toHaveBeenCalledTimes(approved ? 1 : 0);
        expect(changed).toHaveBeenCalledTimes(approved ? 1 : 0);
        expect(readFileSync(destination, 'utf8')).toBe('Original document');
        if (!approved) {
            expect(manager.file.stringify()).toBe(before);
        } else {
            expect(manager.file.getDoc(webName, boardId, 'board')).toEqual(expect.objectContaining({ path: destination, error: undefined }));
        }
    });

    it('rejects a failed refresh and preserves the readable copy and error details', async () => {
        const key = documentKey(boardId, 'board', webName);
        const doc = await manager.addDocument(key.parent, webName);
        const previous = path.join(testData.tmpDir, 'existing.pdf');
        fsUtils.writeTextFile(previous, 'Existing');
        doc.path = previous;
        await manager.file.save();
        const download = jest.spyOn(DocDownload.prototype, 'downloadDocument').mockRejectedValue(new Error('Connection reset'));
        expect((await manager.downloadDocument(key)).path).toBe(previous);
        expect(download).not.toHaveBeenCalled();
        await expect(manager.downloadDocument(key, { overwrite: true })).rejects.toMatchObject({ error: { kind: 'network' } });
        const [result] = await manager.getDocuments({ board: boardId });
        expect(result).toMatchObject({ path: previous, error: { kind: 'network', detail: 'Connection reset' } });
    });

    it('keeps same-title downloads and their indexes independent across reload and removal', async () => {
        const parent = { device: deviceId };
        const urls = ['https://example.com/a/manual.pdf', 'https://example.com/b/manual.pdf'];
        for (const url of urls) {
            await manager.addDocument(parent, url, { title: 'Manual' });
        }
        const [first, second] = urls.map(url => documentKey(deviceId, 'device', url));
        await manager.requestDocument(second, { reason: 'Read B', prompt: false });
        const download = jest.spyOn(DocDownload.prototype, 'downloadDocument').mockImplementation(async (url, destination) => {
            fsUtils.writeTextFile(destination, url.href);
        });
        const a = await manager.downloadDocument(first);
        const index = path.join(a.indexDir!, 'index.txt');
        fsUtils.writeTextFile(index, 'Index A');
        const visible = async () => (await manager.getDocuments(parent)).filter(book => book.title === 'Manual');
        expect((await visible()).map(doc => doc.requested?.reason)).toEqual([undefined, 'Read B']);
        const b = await manager.downloadDocument(second);
        expect(b.requested).toBeUndefined();
        expect(download).toHaveBeenCalledTimes(2);
        expect(readFileSync(b.path!, 'utf8')).toBe(urls[1]);
        await manager.initialize(testData.tmpDir);
        expect((await visible()).map(doc => doc.folder)).toEqual([a.indexDir, b.indexDir]);
        await manager.downloadDocument(second, { overwrite: true });
        expect(await manager.removeLocalCopy(second)).toBe(true);
        expect(fsUtils.fileExists(b.indexDir)).toBe(false);
        expect(readFileSync(a.path!, 'utf8')).toBe(urls[0]);
        expect(readFileSync(index, 'utf8')).toBe('Index A');
    });

    it('keeps the same inventory layout across homes and works after deleting the originals', async () => {
        const home = jest.spyOn(os, 'homedir');
        const folders: string[] = [];
        for (const user of ['alice', 'bob']) {
            const root = path.join(testData.tmpDir, user);
            home.mockReturnValue(root);
            const source = path.join(root, 'books', 'manual.pdf');
            fsUtils.writeTextFile(source, user);
            await manager.initialize(root);
            const doc = await manager.addDocument({ board: boardId }, source);
            fsUtils.deleteFileIfExists(source);
            manager.file.clear();
            await manager.initialize(root);
            const [copy] = await manager.getDocuments({ board: boardId });
            expect(copy.folder).toBe(doc.indexDir);
            expect(readFileSync(copy.path!, 'utf8')).toBe(user);
            folders.push(path.relative(root, copy.folder!));
        }
        expect(folders[0]).toBe(folders[1]);
    });

    it('migrates an unambiguous legacy file only after the inventory can be saved', async () => {
        const legacy = path.join(testData.tmpDir, 'docs', 'Vendor', 'Board', 'manual', 'manual.pdf');
        fsUtils.writeTextFile(legacy, 'Existing manual');
        const doc = manager.file.ensureDoc(webName, boardId, 'board');
        doc.path = legacy;
        const destination = doc.getDestinationPath();
        expect(await manager.file.save()).toBe(ETextFileResult.Success);
        jest.spyOn(manager.file, 'save').mockResolvedValueOnce(ETextFileResult.Error);
        expect(await manager.initialize(testData.tmpDir)).toBe(ETextFileResult.Error);
        expect(fsUtils.fileExists(destination)).toBe(false);
        expect(readFileSync(legacy, 'utf8')).toBe('Existing manual');
        expect(await manager.initialize(testData.tmpDir)).toBe(ETextFileResult.Success);
        expect(fsUtils.fileExists(legacy)).toBe(false);
        expect(readFileSync(destination, 'utf8')).toBe('Existing manual');
        expect(await manager.initialize(testData.tmpDir)).toBe(ETextFileResult.Unchanged);
        expect(manager.file.getDoc(webName, boardId, 'board')!.path).toBe(destination);
    });

    it('detaches every owner of an ambiguous legacy file and preserves it for recovery', async () => {
        const legacy = path.join(testData.tmpDir, 'docs', 'Vendor', 'Board', 'manual', 'manual.pdf');
        const index = path.join(path.dirname(legacy), 'index.txt');
        fsUtils.writeTextFile(legacy, 'Unknown owner');
        fsUtils.writeTextFile(index, 'Legacy index');
        const urls = ['https://example.com/a/manual.pdf', 'https://example.com/b/manual.pdf'];
        for (const url of urls) {
            manager.file.ensureDoc(url, boardId, 'board').path = legacy;
        }
        expect(await manager.file.save()).toBe(ETextFileResult.Success);
        expect(await manager.initialize(testData.tmpDir)).toBe(ETextFileResult.Success);
        const books = await manager.getDocuments({ board: boardId });
        expect(books.map(doc => doc.name)).toEqual(urls);
        expect(books.map(doc => [doc.path, doc.error?.kind])).toEqual([[undefined, 'missing-file'], [undefined, 'missing-file']]);
        expect(await manager.removeLocalCopy(books[0])).toBe(false);
        await manager.importDocument(books[1], legacy);
        expect(await manager.removeLocalCopy(books[1])).toBe(true);
        expect(readFileSync(legacy, 'utf8')).toBe('Unknown owner');
        expect(readFileSync(index, 'utf8')).toBe('Legacy index');
    });

    it('prepares common Arm PDF metadata and transfer arguments', async () => {
        manager.dispose();
        const downloader = new DocDownload();
        const download = jest.spyOn(downloader, 'downloadDocument').mockResolvedValue(undefined);
        manager = new DocManager(path.join(__dirname, 'arm-docs.json'), downloader);
        await manager.initialize(testData.tmpDir);
        const name = 'https://developer.arm.com/documentation/100230/latest';
        const destination = path.join(testData.tmpDir, 'docs', '100230-latest', '100230-latest.pdf');
        const doc = manager.file.ensureDoc(name, 'arm-docs', 'common');
        doc.id = '100230';
        doc.version = 'latest';
        doc.format = 'pdf';
        doc.metadataUrl = 'https://documentation-service.arm.com/documentation/100230/latest';
        doc.error = 'Previous error';
        await manager.file.save();

        try {
            expect((await manager.downloadDocument(documentKey('arm-docs', 'common', name))).path).toBe(destination);

            expect(download).toHaveBeenCalledWith(new URL(doc.metadataUrl), destination, true, '100230', {});
            const stored = new DocsYamlFile(manager.file.fileName);
            expect(await stored.load()).toBe(ETextFileResult.Success);
            expect(stored.getDoc(name, 'arm-docs', 'common')).toEqual(expect.objectContaining({
                name, id: '100230', version: 'latest', format: 'pdf', metadataUrl: doc.metadataUrl,
                path: destination, error: undefined,
            }));
        } finally {
            download.mockRestore();
        }
    });

    it('shares one transfer and preserves metadata changed during the download', async () => {
        const key = documentKey(boardId, 'board', webName);
        await manager.addDocument(key.parent, webName);
        const download = jest.spyOn(DocDownload.prototype, 'downloadDocument').mockImplementation(async (_url, destination) => {
            await manager.addDocument(key.parent, webName, { title: 'Updated manual' });
            fsUtils.writeTextFile(destination, '%PDF-manual');
        });
        const [first, second] = await Promise.all([manager.downloadDocument(key), manager.downloadDocument(key)]);
        expect(download).toHaveBeenCalledTimes(1);
        expect(first.path).toBe(second.path);
        expect(first.title).toBe('Updated manual');
    });

    it('does not recreate an entry removed during a download', async () => {
        const key = documentKey(boardId, 'board', webName);
        await manager.addDocument(key.parent, webName);
        jest.spyOn(DocDownload.prototype, 'downloadDocument').mockImplementation(async () => {
            manager.file.removeDoc(webName, boardId, 'board');
            await manager.file.save();
        });
        await expect(manager.downloadDocument(key)).rejects.toMatchObject({ error: { kind: 'missing-file' } });
        expect(await manager.getDocuments({ board: boardId })).toEqual([]);
    });

    it('lists explicit additions under their hardware or common Arm parent after a reload', async () => {
        await manager.addBooks(createBuild({ device: deviceId, 'device-books': [{ name: webName, title: 'Pack title' }] }));
        const key = documentKey(deviceId, 'device', webName);
        await manager.addDocument(key.parent, key.name, { title: 'My manual' });
        const arm = await manager.addDocument({ common: 'arm-docs' }, 'https://developer.arm.com/documentation/123456/latest');
        const changed = jest.fn();
        manager.onDidChangeDocuments(changed);
        const otherWindow = new DocsYamlFile(manager.file.fileName);
        await otherWindow.load();
        otherWindow.getDoc(webName, deviceId, 'device')!.category = 'reference';
        await otherWindow.save();
        await manager.refreshDocuments(otherWindow.fileName);
        expect(changed).toHaveBeenCalledWith({});
        expect(await manager.getDocuments({ device: deviceId })).toEqual([
            expect.objectContaining({ name: webName, title: 'My manual', category: 'reference', user: true }),
            expect.objectContaining({ arm: expect.objectContaining({ id: 'ihi0029' }) }),
            expect.objectContaining({ name: arm.name, arm: expect.objectContaining({ id: '123456', version: 'latest' }) }),
        ]);
        expect((await manager.getDocuments({ board: boardId })).map(doc => doc.name)).toEqual([arm.name]);
    });

    it('accepts a manual import for a page and clears its request', async () => {
        const name = 'https://example.com/manual.html';
        const key = documentKey(boardId, 'board', name);
        await manager.addDocument(key.parent, name);
        await expect(manager.downloadDocument(key)).rejects.toMatchObject({ error: { kind: 'not-pdf' } });
        await manager.requestDocument(key, { reason: 'Read the register map' });
        const [pending] = await manager.getDocuments({ board: boardId });
        expect(pending.requested).toMatchObject({ by: 'agent', reason: 'Read the register map' });
        const source = path.join(testData.tmpDir, 'source.pdf');
        fsUtils.writeTextFile(source, '%PDF-local');
        const imported = await manager.importDocument(key, source);
        expect(readFileSync(imported.path!, 'utf8')).toBe('%PDF-local');
        expect(imported.requested).toBeUndefined();
        expect(imported.documentError).toBeUndefined();
        expect((await manager.getDocuments({ board: boardId }))[0]).toMatchObject({ name, location: 'link', user: true, path: imported.path });
        expect(await manager.removeLocalCopy(key)).toBe(true);
    });

    it.each([
        { name: 'https://example.com/manual.html', localPath: 'manual.pdf' },
        { name: path.resolve('manual.pdf'), localPath: 'manual.pdf' },
        { name: webName, localPath: '' },
        { name: webName, localPath: 'https://example.com/download.pdf' },
        { name: 'missing', localPath: 'manual.pdf' },
    ])('rejects a local path "$localPath" for "$name" without changing documents or notifying', async ({ name, localPath }) => {
        const originalPath = path.join(testData.tmpDir, 'original.pdf');
        if (name !== 'missing') {
            manager.file.ensureDoc(name, boardId, 'board').path = originalPath;
            expect(await manager.file.save()).toBe(ETextFileResult.Success);
        }
        const changed = jest.fn();
        manager.onDidChangeDocuments(changed);

        await expect(manager.importDocument(documentKey(boardId, 'board', name), localPath)).rejects.toThrow();
        expect(manager.file.getDoc(name, boardId, 'board')?.path).toBe(name === 'missing' ? undefined : originalPath);
        expect(changed).not.toHaveBeenCalled();
    });

    it.each(['board', 'device', 'common'].flatMap(parentTag => ['import', 'download'].map(operation => ({ parentTag, operation }))))(
        'removes a local $parentTag $operation copy and persists the remote reference', async ({ parentTag, operation }) => {
            const parentId = parentTag === 'common' ? 'arm-docs' : parentTag === 'board' ? boardId : deviceId;
            const doc = parentTag === 'common' ? manager.file.getDocs(parentId, parentTag)[0] : manager.file.ensureDoc(webName, parentId, parentTag);
            doc.title = 'Selected manual';
            doc.category = 'reference';
            await manager.file.save();
            const source = path.join(testData.tmpDir, 'source.pdf');
            fsUtils.writeTextFile(source, 'Original');
            if (operation === 'import') {
                expect(await manager.importDocument(documentKey(parentId, parentTag, doc.name), source)).toHaveProperty('path');
            } else {
                jest.spyOn(DocDownload.prototype, 'downloadDocument').mockImplementationOnce(async (_url, destination) => {
                    fsUtils.writeTextFile(destination, 'Original');
                });
                await manager.downloadDocument(documentKey(parentId, parentTag, doc.name));
            }
            const destination = doc.path!;
            const companion = path.join(doc.indexDir!, 'companion.txt');
            fsUtils.writeTextFile(companion, 'Companion');
            const other = manager.file.ensureDoc('https://example.com/other.pdf', parentId, parentTag);
            other.path = source;
            doc.error = 'Previous error';
            await manager.file.save();
            const changed = jest.fn();
            manager.onDidChangeDocuments(changed);

            expect(manager.hasLocalCopy(doc)).toBe(true);
            expect(await manager.removeLocalCopy(documentKey(parentId, parentTag, doc.name))).toBe(true);

            expect(fsUtils.fileExists(destination)).toBe(false);
            expect(readFileSync(source, 'utf8')).toBe('Original');
            expect(fsUtils.fileExists(companion)).toBe(false);
            const stored = new DocsYamlFile(manager.file.fileName);
            expect(await stored.load()).toBe(ETextFileResult.Success);
            expect(stored.getDoc(doc.name, parentId, parentTag)).toEqual(expect.objectContaining({
                name: doc.name, title: 'Selected manual', category: 'reference', locationType: 'W',
                id: doc.id, version: doc.version, format: doc.format, metadataUrl: doc.metadataUrl,
                path: undefined, error: undefined, mode: undefined,
            }));
            expect(stored.getDoc(other.name, parentId, parentTag)?.path).toBe(source);
            expect(manager.hasLocalCopy(doc)).toBe(false);
            expect(changed).toHaveBeenCalledTimes(1);
            await manager.initialize(testData.tmpDir);
            expect(manager.file.getDoc(doc.name, parentId, parentTag)?.path).toBeUndefined();
        },
    );

    it.each(['L', 'P', 'remote', 'missing-file', 'external', 'other-destination', 'directory', 'missing-record'])(
        'rejects local-copy removal for %s without changing files or inventory', async state => {
            const name = state === 'H' ? 'https://example.com/manual.html' : state === 'L' ? path.join(testData.tmpDir, 'local.pdf')
                : state === 'P' ? '${CMSIS_PACK_ROOT}/manual.pdf' : webName;
            const doc = manager.file.ensureDoc(name, boardId, 'board');
            const destination = path.join(doc.indexDir!, 'manual.pdf');
            const external = path.join(testData.tmpDir, 'external.pdf');
            fsUtils.writeTextFile(external, 'External');
            if (state === 'directory') {
                fsUtils.createDirectory(destination);
            } else if (state !== 'missing-file') {
                fsUtils.writeTextFile(destination, 'Original');
            }
            const otherDestination = path.join(path.dirname(destination), 'other.pdf');
            fsUtils.writeTextFile(otherDestination, 'Other');
            doc.path = state === 'remote' ? undefined : state === 'external' ? external : state === 'other-destination' ? otherDestination : destination;
            doc.mode = state === 'user' ? 'user' : undefined;
            doc.error = 'Previous error';
            await manager.file.save();
            const before = manager.file.stringify();
            const changed = jest.fn();
            manager.onDidChangeDocuments(changed);

            expect(manager.hasLocalCopy(doc)).toBe(state === 'missing-record');
            expect(await manager.removeLocalCopy(documentKey(boardId, 'board', state === 'missing-record' ? 'missing' : name))).toBe(false);

            expect(manager.file.stringify()).toBe(before);
            expect(readFileSync(external, 'utf8')).toBe('External');
            expect(readFileSync(otherDestination, 'utf8')).toBe('Other');
            expect(fsUtils.fileExists(destination)).toBe(state !== 'missing-file');
            expect(changed).not.toHaveBeenCalled();
        },
    );

    it('retains the local copy and inventory when deletion fails', async () => {
        const doc = manager.file.ensureDoc(webName, boardId, 'board');
        doc.path = doc.getDestinationPath();
        fsUtils.writeTextFile(doc.path, 'Original');
        doc.error = 'Previous error';
        await manager.file.save();
        const before = manager.file.stringify();
        const changed = jest.fn();
        manager.onDidChangeDocuments(changed);
        jest.spyOn(fsUtils, 'deleteDirectory').mockImplementationOnce(() => { throw new Error('Access denied'); });
        await expect(manager.removeLocalCopy(documentKey(boardId, 'board', webName))).rejects.toThrow('Access denied');
        expect(manager.file.stringify()).toBe(before);
        expect(readFileSync(doc.path!, 'utf8')).toBe('Original');
    });

    it('removes the final copy after an active download completes', async () => {
        const doc = manager.file.ensureDoc(webName, boardId, 'board');
        doc.path = doc.getDestinationPath();
        fsUtils.writeTextFile(doc.path, 'Original');
        await manager.file.save();
        let finishDownload!: () => void;
        const completed = new Promise<void>(resolve => { finishDownload = resolve; });
        let downloadStarted!: () => void;
        const started = new Promise<void>(resolve => { downloadStarted = resolve; });
        jest.spyOn(DocDownload.prototype, 'downloadDocument').mockImplementationOnce(async (_url, destination) => {
            downloadStarted();
            await completed;
            fsUtils.writeTextFile(destination, 'Downloaded');
        });

        const download = manager.downloadDocument(documentKey(boardId, 'board', webName), { overwrite: true });
        await started;
        const removal = manager.removeLocalCopy(documentKey(boardId, 'board', webName));
        finishDownload();
        await download;
        expect(await removal).toBe(true);
        expect(fsUtils.fileExists(doc.getDestinationPath())).toBe(false);
        expect(manager.file.getDoc(webName, boardId, 'board')?.path).toBeUndefined();
    });

    it('removes the selected managed directory and companions while retaining other documents and the source', async () => {
        const source = path.join(testData.tmpDir, 'source', 'manual.pdf');
        fsUtils.writeTextFile(source, 'Original');
        const selected = await manager.addDocument({ board: boardId }, source, { title: 'Board user manual' });
        const other = await manager.addDocument({ device: deviceId }, source, { title: 'Device user manual' });
        const siblingSource = path.join(testData.tmpDir, 'source', 'other.pdf');
        fsUtils.writeTextFile(siblingSource, 'Other');
        const sibling = await manager.addDocument({ board: boardId }, siblingSource, { title: 'Other manual' });
        fsUtils.writeTextFile(path.join(selected!.indexDir!, 'generated', 'index.txt'), 'Companion');

        expect(await manager.removeDocument(documentKey(boardId, 'board', selected!.name))).toBe(true);

        expect(fsUtils.fileExists(selected!.indexDir)).toBe(false);
        expect(fsUtils.fileExists(path.dirname(selected!.indexDir!))).toBe(true);
        expect(readFileSync(other!.path!, 'utf8')).toBe('Original');
        expect(readFileSync(sibling!.path!, 'utf8')).toBe('Other');
        expect(readFileSync(source, 'utf8')).toBe('Original');
        const stored = new DocsYamlFile(manager.file.fileName);
        expect(await stored.load()).toBe(ETextFileResult.Success);
        expect(stored.getDoc(source, boardId, 'board')).toBeUndefined();
        expect(stored.getDoc(source, deviceId, 'device')?.path).toBe(other!.path);
    });

    it('removes an entry whose managed directory is already missing', async () => {
        const doc = manager.file.ensureDoc('manual.pdf', boardId, 'board');
        doc.mode = 'user';
        doc.path = doc.getDestinationPath();
        await manager.file.save();

        expect(await manager.removeDocument(documentKey(boardId, 'board', doc.name))).toBe(true);
        expect(manager.file.getDoc(doc.name, boardId, 'board')).toBeUndefined();
    });

    it('removes a legacy external entry without deleting its file', async () => {
        const source = path.join(testData.tmpDir, 'external', 'manual.pdf');
        fsUtils.writeTextFile(source, 'Original');
        const doc = manager.file.ensureDoc(source, boardId, 'board');
        doc.mode = 'user';
        doc.path = source;
        await manager.file.save();

        expect(await manager.removeDocument(documentKey(boardId, 'board', source))).toBe(true);
        expect(readFileSync(source, 'utf8')).toBe('Original');
    });

    it('retains the entry and reports a managed-directory deletion failure', async () => {
        const source = path.join(testData.tmpDir, 'source.pdf');
        fsUtils.writeTextFile(source, 'Original');
        const doc = await manager.addDocument({ board: boardId }, source, { title: 'Manual' });
        const before = manager.file.stringify();
        jest.spyOn(fsUtils, 'deleteDirectory').mockImplementationOnce(() => { throw new Error('Access denied'); });
        await expect(manager.removeDocument(documentKey(boardId, 'board', source))).rejects.toThrow('Access denied');
        expect(manager.file.stringify()).toBe(before);
        expect(readFileSync(doc.path!, 'utf8')).toBe('Original');
    });

    it.each([webName, 'missing'])('does not remove an imported or missing document: %s', async name => {
        await manager.addBooks(createBuild({ board: boardId, 'board-books': [{ name: webName }] }));
        const changed = jest.fn();
        manager.onDidChangeDocuments(changed);

        expect(await manager.removeDocument(documentKey(boardId, 'board', name))).toBe(false);
        expect(manager.getBooks(boardId, 'board')).toEqual([expect.objectContaining({ name: webName, mode: undefined })]);
        expect(changed).not.toHaveBeenCalled();
    });

    it('retains build and user books added concurrently to the same manager', async () => {
        const userName = 'https://example.com/user.pdf';
        await Promise.all([
            manager.addBooks(createBuild({ board: boardId, 'board-books': [{ name: webName }] })),
            manager.addDocument({ board: boardId }, userName, { title: 'User manual' }),
        ]);

        expect(manager.getBooks(boardId, 'board')).toEqual([
            expect.objectContaining({ name: webName, mode: undefined }),
            expect.objectContaining({ name: userName, title: 'User manual', mode: 'user' }),
        ]);
    });

    it('notifies when conversion changes the document inventory', async () => {
        const changed = jest.fn();
        manager.onDidChangeDocuments(changed);

        await manager.initialize(testData.tmpDir);
        await manager.addBooks(createBuild({ board: boardId, 'board-books': [{ name: webName }] }));

        expect(changed).toHaveBeenCalledTimes(1);
    });
});
