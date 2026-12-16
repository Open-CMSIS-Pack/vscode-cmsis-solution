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
import { fileURLToPath } from 'node:url';
import { constructor } from '@open-cmsis-pack/cmsis-common/constructor';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';
import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { Event, EventEmitter } from 'vscode';
import { expandRootVars, getCmsisPackRoot, pathIsAncestor, pathsEqual } from '../utils/path-utils';
import * as fsUtils from '../utils/fs-utils';
import { splitPackId } from '../data-manager/pack-data';
import { DocsYamlFile, getDocParentId, getWebLocationType, IDocRef } from './docs-yaml-file';
import { ArmDocs, armDocName, armDocRef, cbuildCore } from './arm-docs';
import { DocDownload } from './doc-download';
import type { CsolutionApiV3 } from '../../api/csolution';
import type { Device } from '../json-rpc/csolution-rpc-client';
import { documentKey, documentInfo, DocumentFailure } from './document-info';

type DeviceDocumentInfo = Pick<Device, 'ADI' | 'npu'>;

export type DocumentConfirmation = (existingPaths: readonly string[]) => Promise<boolean>;
const MISSING_LOCAL_DOCUMENT = 'File not exists';

export interface DocManager {
    readonly file: DocsYamlFile;
    readonly onDidChangeDocuments: Event<CsolutionApiV3.DocumentsChangeEvent>;
    dispose(): void;
    initialize(docsDirectory: string): Promise<ETextFileResult>;
    addBooks(cbuild: CTreeItem): Promise<void>;
    getBooks(parentId: string, parentTag: string, cbuild?: CTreeItem, device?: DeviceDocumentInfo, cores?: readonly string[]): readonly IDocRef[];
    getArmBooks(cbuild?: CTreeItem, device?: DeviceDocumentInfo): readonly IDocRef[];
    getDocuments(target: CsolutionApiV3.DocumentTarget, device?: DeviceDocumentInfo): Promise<CsolutionApiV3.DocumentInfo[]>;
    refreshDocuments(changedPath?: string): Promise<void>;
    addDocument(parent: CsolutionApiV3.DocumentParent, source: string, options?: CsolutionApiV3.AddDocumentOptions, confirm?: DocumentConfirmation): Promise<IDocRef>;
    downloadDocument(key: CsolutionApiV3.DocumentKey, options?: CsolutionApiV3.DownloadOptions, confirm?: DocumentConfirmation): Promise<IDocRef>;
    importDocument(key: CsolutionApiV3.DocumentKey, localPath: string, options?: { overwrite?: boolean }, confirm?: DocumentConfirmation): Promise<IDocRef>;
    requestDocument(key: CsolutionApiV3.DocumentKey, request: CsolutionApiV3.DocumentRequest): Promise<IDocRef>;
    clearDocumentRequest(key: CsolutionApiV3.DocumentKey): Promise<void>;
    hasLocalCopy(doc: IDocRef): boolean;
    removeLocalCopy(key: CsolutionApiV3.DocumentKey): Promise<boolean>;
    removeDocument(key: CsolutionApiV3.DocumentKey): Promise<boolean>;
}

class DocManagerImpl implements DocManager {
    public readonly file = new DocsYamlFile();
    private readonly changeEmitter = new EventEmitter<CsolutionApiV3.DocumentsChangeEvent>();
    public readonly onDidChangeDocuments = this.changeEmitter.event;
    private pendingUpdate: Promise<unknown> = Promise.resolve();
    private readonly downloads = new Map<string, Promise<IDocRef>>();

    private readonly armDocs: ArmDocs;

    constructor(catalogFileName?: string, private readonly downloader = new DocDownload()) {
        this.armDocs = new ArmDocs(catalogFileName);
    }

    dispose(): void {
        this.changeEmitter.dispose();
    }

    async initialize(docsDirectory: string): Promise<ETextFileResult> {
        if (!this.armDocs.isLoaded) {
            await this.armDocs.load();
        }
        const fileName = path.join(docsDirectory, 'docs.yml');
        if (this.file.fileName !== fileName) {
            this.file.clear();
            this.file.fileName = fileName;
        }
        if (await this.file.load() === ETextFileResult.Error) {
            return ETextFileResult.Error;
        }
        this.addArmBooks();
        for (const parent of this.file.getDocParents()) {
            for (const doc of parent.docs) {
                this.checkLocalPath(doc);
            }
        }
        return this.file.save();
    }

    private checkLocalPath(doc: IDocRef): void {
        if (doc.path === undefined) {
            return;
        }
        const hadMissingPathError = doc.error === MISSING_LOCAL_DOCUMENT;
        if (!fsUtils.fileExists(doc.path) || !fsUtils.getFileStats(doc.path).isFile()) {
            if (!hadMissingPathError || doc.documentError?.kind !== 'missing-file') {
                doc.documentError = new DocumentFailure('missing-file', MISSING_LOCAL_DOCUMENT).error;
            }
        } else if (hadMissingPathError) {
            doc.documentError = undefined;
        }
    }

    async addBooks(cbuild: CTreeItem): Promise<void> {
        if (!cbuild.getValue('device') && !cbuild.getValue('board')) {
            return;
        }
        await this.update(() => {
            this.addCbuildBooks(cbuild, 'device');
            this.addCbuildBooks(cbuild, 'board');
        });
    }

    private addCbuildBooks(cbuild: CTreeItem, parentTag: string): void {
        const parentId = getDocParentId(cbuild.getValue(parentTag), parentTag);
        if (!parentId) {
            return;
        }
        this.file.ensureParent(parentId, parentTag, cbuild.getValue(`${parentTag}-pack`));
        for (const book of cbuild.getGrandChildren(`${parentTag}-books`)) {
            const name = book.getValue('name');
            const docPath = name && !getWebLocationType(name)
                ? book.resolvePath(expandRootVars(name.startsWith('file://') ? fileURLToPath(name) : name))
                : undefined;
            this.addBook(parentId, parentTag, name, book.getValue('title'), book.getValue('category'), docPath);
        }
    }

    private addArmBooks(): void {
        for (const entry of this.armDocs.all()) {
            const doc = this.file.ensureDoc(armDocName(entry), 'arm-docs', 'common');
            if (doc.mode === 'user') {
                continue;
            }
            doc.title = entry.title;
            doc.category = entry.kind;
            doc.id = entry.docId;
            doc.version = entry.version;
            doc.format = entry.format;
            doc.metadataUrl = `https://documentation-service.arm.com/documentation/${entry.docId}/${entry.version}`;
            if (!fsUtils.fileExists(doc.path)) {
                const destination = doc.getDestinationPath();
                if (fsUtils.fileExists(destination)) {
                    doc.path = destination;
                }
            }
        }
    }

    getBooks(parentId: string, parentTag: string, cbuild?: CTreeItem, device?: DeviceDocumentInfo, cores: readonly string[] = [cbuildCore(cbuild)]): readonly IDocRef[] {
        const hardwareBooks = this.file.getDocs(parentId, parentTag);
        const armBooks = parentTag === 'device' ? this.armBooksForCores(cores, this.getDeviceDocumentIds(parentId, device)) : [];
        return this.uniqueBooks([...hardwareBooks, ...armBooks]);
    }

    getArmBooks(cbuild?: CTreeItem, device?: DeviceDocumentInfo): readonly IDocRef[] {
        return this.armBooksForCores([cbuildCore(cbuild)], this.getDeviceDocumentIds(cbuild?.getValueAsString('device'), device));
    }

    private getDeviceDocumentIds(deviceId?: string, device?: DeviceDocumentInfo): string[] {
        return [
            ...this.armDocs.getCoreSightDocumentIds(device?.ADI),
            ...this.armDocs.getNpuDocumentIds(deviceId, device?.npu?.map(({ n }) => n)),
        ];
    }

    private armBooksForCores(cores: readonly string[], additionalIds: string[]): readonly IDocRef[] {
        const stored = this.file.getDocs('arm-docs', 'common');
        const ids = new Set([...additionalIds, ...cores.flatMap(core => this.armDocs.getDocumentIds(core))]);
        return stored.filter(doc => doc.mode === 'user' || (doc.id && ids.has(doc.id)));
    }

    private async loadDocuments(): Promise<void> {
        const result = await this.file.load();
        if (result === ETextFileResult.Error) {
            throw new DocumentFailure('unknown', this.file.errors.join('; '));
        }
        if (result === ETextFileResult.NotExists) {
            this.file.clear();
        }
    }

    async refreshDocuments(changedPath?: string): Promise<void> {
        await this.queueUpdate(async () => {
            const refreshAll = !changedPath || pathsEqual(changedPath, this.file.fileName);
            await this.loadDocuments();
            const affected = this.file.getDocParents().flatMap(parent => parent.docs)
                .filter(doc => refreshAll || (doc.path && pathsEqual(changedPath, doc.path)));
            for (const doc of affected) {
                this.checkLocalPath(doc);
            }
            if (this.file.isModified()) {
                await this.saveDocuments();
            }
            if (refreshAll) {
                this.changeEmitter.fire({});
            } else if (affected.length) {
                this.changeEmitter.fire({ documents: affected.map(doc => documentKey(doc.parentId, doc.parentTag, doc.name)) });
            }
        });
    }

    async getDocuments(target: CsolutionApiV3.DocumentTarget, device?: DeviceDocumentInfo): Promise<CsolutionApiV3.DocumentInfo[]> {
        await this.pendingUpdate;
        await this.loadDocuments();
        return this.uniqueBooks([
            ...this.file.getDocs(getDocParentId(target.device, 'device') ?? '', 'device'),
            ...this.file.getDocs(target.board ?? '', 'board'),
            ...this.armBooksForCores(target.cores ?? [], target.device ? this.getDeviceDocumentIds(target.device, device) : []),
        ]).map(documentInfo);
    }

    private uniqueBooks(books: readonly IDocRef[]): IDocRef[] {
        const byTitle = new Map<string, IDocRef>();
        for (const book of books) {
            const title = book.title.trim().replace(/\s+/g, ' ').toLowerCase();
            const current = byTitle.get(title);
            if (!current || this.bookPreference(book) > this.bookPreference(current)) {
                byTitle.set(title, book);
            }
        }
        return [...byTitle.values()];
    }

    private bookPreference(book: IDocRef): number {
        const location = book.locationType;
        // Keep the original source path for pack matching. A downloaded or imported copy can live elsewhere.
        const localName = book.isWeb() ? undefined
            : expandRootVars(book.name.startsWith('file://') ? fileURLToPath(book.name) : book.name);
        const localPath = book.path ? expandRootVars(book.path) : localName;
        // A saved path can outlive the file. Check that a PDF file is still available before preferring it.
        const hasPdf = fsUtils.fileExists(localPath) && path.extname(localPath).toLowerCase() === '.pdf'
            && fsUtils.getFileStats(localPath).isFile();

        const ownerPack = splitPackId(this.file.getDocParent(book.parentId, book.parentTag)?.packId);
        // The build inventory can list remote manuals from a pack alongside its bundled files.
        const fromPack = location === 'P' || (book.parentTag !== 'common' && book.mode !== 'user');
        // Match bundled files against the device's DFP or board's BSP directory.
        // Other pack entries inherit the hardware parent's pack.
        const fromOwnerPack = ownerPack !== undefined && (location === 'P' && localName !== undefined
            ? pathIsAncestor(path.join(getCmsisPackRoot(), ownerPack.vendor, ownerPack.name, ownerPack.version ?? ''), localName)
            : fromPack);

        // Rank by available PDF, then pack origin, then owning pack. Each weight exceeds the lower weights combined.
        return Number(hasPdf) * 4 + Number(fromPack) * 2 + Number(fromOwnerPack);
    }

    private update<T>(operation: () => T | Promise<T>, key?: CsolutionApiV3.DocumentKey, copyChanged = false): Promise<T> {
        return this.queueUpdate(async () => {
            await this.loadDocuments();
            const value = await operation();
            const saved = await this.saveDocuments();
            if (saved === ETextFileResult.Success || copyChanged) {
                this.changeEmitter.fire(key ? { documents: [{ parent: key.parent, name: key.name }] } : {});
            }
            return value;
        });
    }

    private async saveDocuments(): Promise<ETextFileResult> {
        const saved = await this.file.save();
        if (saved === ETextFileResult.Error) {
            throw new DocumentFailure('unknown', this.file.errors.join('; '));
        }
        return saved;
    }

    private queueUpdate<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.pendingUpdate.then(operation);
        this.pendingUpdate = result.catch(() => {});
        return result.catch(error => {
            if (error instanceof DocumentFailure) {
                throw error;
            }
            throw new DocumentFailure('unknown', error instanceof Error ? error.message : String(error));
        });
    }

    private findDocument({ parent, name }: CsolutionApiV3.DocumentKey): IDocRef | undefined {
        const [[tag, id]] = Object.entries(parent);
        return this.file.getDoc(name, id, tag);
    }

    private requireDocument(key: CsolutionApiV3.DocumentKey): IDocRef {
        const doc = this.findDocument(key);
        if (!doc) {
            throw new DocumentFailure('missing-file', `Unknown document: ${key.name}`);
        }
        return doc;
    }

    async addDocument(parent: CsolutionApiV3.DocumentParent, source: string, options: CsolutionApiV3.AddDocumentOptions = {}, confirm?: DocumentConfirmation): Promise<IDocRef> {
        const [[tag, id]] = Object.entries(parent);
        const parentId = getDocParentId(id, tag);
        if (!parentId || !source) {
            throw new DocumentFailure('unknown', 'A document parent and source are required.');
        }
        const web = !!getWebLocationType(source);
        let name: string;
        try {
            name = web ? source : path.resolve(expandRootVars(source.startsWith('file://') ? fileURLToPath(source) : source));
        } catch (error) {
            throw new DocumentFailure('unknown', error instanceof Error ? error.message : String(error));
        }
        const key = documentKey(parentId, tag, name);
        return this.update(async () => {
            let doc: IDocRef;
            if (web) {
                const arm = tag === 'common' ? armDocRef(name) : undefined;
                if (tag === 'common' && !arm) {
                    throw new DocumentFailure('unknown', 'Expected an Arm documentation URL.');
                }
                doc = this.file.ensureDoc(name, parentId, tag);
                if (arm) {
                    doc.id = arm.id;
                    doc.version = arm.version;
                    doc.metadataUrl = this.armDocs.metadataUrl(name);
                    doc.format = 'pdf';
                }
                if (options.format) {
                    doc.format = options.format;
                }
            } else {
                if (tag === 'common') {
                    throw new DocumentFailure('unknown', 'Expected an Arm documentation URL.');
                }
                const existing = this.file.getDocs(parentId, tag).find(item => item.mode === 'user' && !item.isWeb()
                    && pathsEqual(path.basename(item.name), path.basename(name)));
                const candidate = existing ?? new DocsYamlFile(this.file.fileName).ensureDoc(name, parentId, tag);
                candidate.mode = 'user';
                const sameSource = existing && pathsEqual(existing.name, name) && fsUtils.fileExists(existing.path);
                const destination = sameSource && !options.overwrite && !confirm ? existing.path
                    : await this.copyDocument(candidate, name, !!options.overwrite, confirm);
                doc = existing ?? this.file.ensureDoc(name, parentId, tag);
                key.name = doc.name;
                doc.path = destination;
            }
            doc.mode = 'user';
            if (options.title !== undefined) {
                doc.title = options.title;
            }
            if (options.category !== undefined) {
                doc.category = options.category;
            }
            return doc;
        }, key, !web);
    }

    downloadDocument(key: CsolutionApiV3.DocumentKey, options: CsolutionApiV3.DownloadOptions = {}, confirm?: DocumentConfirmation): Promise<IDocRef> {
        const id = JSON.stringify([key.parent, key.name]);
        const active = this.downloads.get(id);
        if (active) {
            return active;
        }
        const transfer = this.download(key, options, confirm).finally(() => this.downloads.delete(id));
        this.downloads.set(id, transfer);
        return transfer;
    }

    private async download(key: CsolutionApiV3.DocumentKey, options: CsolutionApiV3.DownloadOptions, confirm?: DocumentConfirmation): Promise<IDocRef> {
        await this.pendingUpdate;
        await this.loadDocuments();
        const doc = this.requireDocument(key);
        try {
            if (!doc.isPdf()) {
                throw new DocumentFailure('not-pdf', 'Automatic download requires a PDF URL.', doc.name);
            }
            const destination = doc.getDestinationPath();
            if (confirm && fsUtils.fileExists(destination)) {
                if (!await confirm([destination])) {
                    throw new DocumentFailure('cancelled', 'Download cancelled.');
                }
            } else if (!options.overwrite) {
                if (documentInfo(doc).path) {
                    return doc;
                }
                if (fsUtils.fileExists(destination) && fsUtils.getFileStats(destination).isFile()) {
                    return this.update(() => {
                        const current = this.requireDocument(key);
                        current.path = destination;
                        return current;
                    }, key);
                }
            }
            const edition = await this.downloader.downloadDocument(doc.downloadUrl, destination, true, doc.parentTag === 'common' ? doc.id : undefined, options);
            return await this.update(() => {
                const current = this.requireDocument(key);
                current.path = destination;
                current.setValue('resolved-version', edition?.resolvedVersion).setValue('version-label', edition?.versionLabel);
                return current;
            }, key, true);
        } catch (error) {
            const failure = error instanceof DocumentFailure ? error : new DocumentFailure(
                error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'network',
                error instanceof Error ? error.message : String(error ?? 'Download failed'), doc.name);
            if (failure.error.kind !== 'cancelled') {
                await this.update(() => {
                    const current = this.findDocument(key);
                    if (current) {
                        current.documentError = failure.error;
                    }
                }, key);
            }
            throw failure;
        }
    }

    async importDocument(key: CsolutionApiV3.DocumentKey, localPath: string, options: { overwrite?: boolean } = {}, confirm?: DocumentConfirmation): Promise<IDocRef> {
        await this.waitForDownload(key);
        return this.update(async () => {
            const doc = this.requireDocument(key);
            if (!doc.isWeb()) {
                throw new DocumentFailure('unknown', 'Import requires a document URL.');
            }
            doc.path = await this.copyDocument(doc, localPath, !!options.overwrite, confirm);
            return doc;
        }, key, true);
    }

    private async copyDocument(doc: IDocRef, localPath: string, overwrite: boolean, confirm?: DocumentConfirmation): Promise<string> {
        const source = path.resolve(expandRootVars(localPath.startsWith('file://') ? fileURLToPath(localPath) : localPath));
        if (!fsUtils.fileExists(source) || !fsUtils.getFileStats(source).isFile()) {
            throw new DocumentFailure('missing-file', `Expected a local file: ${localPath}`);
        }
        const destination = doc.getDestinationPath(doc.path ?? source);
        if (pathsEqual(source, destination)) {
            return destination;
        }
        if (!overwrite && fsUtils.fileExists(destination)) {
            if (!confirm) {
                throw new DocumentFailure('exists', `File already exists: ${destination}`);
            }
            if (!await confirm([destination])) {
                throw new DocumentFailure('cancelled', 'Import cancelled.');
            }
        }
        fsUtils.createDirectory(path.dirname(destination));
        fsUtils.copyFile(source, destination);
        return destination;
    }

    requestDocument(key: CsolutionApiV3.DocumentKey, request: CsolutionApiV3.DocumentRequest): Promise<IDocRef> {
        return this.update(() => {
            const doc = this.requireDocument(key);
            if (!documentInfo(doc).path) {
                if (!doc.isWeb()) {
                    throw new DocumentFailure('missing-file', 'A document URL is required to request a copy.');
                }
                doc.requested = { by: request.by ?? 'agent', reason: request.reason, at: new Date().toISOString() };
                if (request.error) {
                    doc.documentError = request.error;
                }
            }
            return doc;
        }, key);
    }

    async clearDocumentRequest(key: CsolutionApiV3.DocumentKey): Promise<void> {
        await this.update(() => { this.requireDocument(key).requested = undefined; }, key);
    }

    private get managedRoot(): string {
        return path.resolve(path.dirname(this.file.fileName), 'docs');
    }

    hasLocalCopy(doc: IDocRef): boolean {
        if (!doc.isWeb() || !fsUtils.fileExists(doc.path)) {
            return false;
        }
        try {
            return pathIsAncestor(this.managedRoot, doc.path) && pathsEqual(doc.path, doc.getDestinationPath())
                && fsUtils.getFileStats(doc.path).isFile();
        } catch {
            return false;
        }
    }

    private async waitForDownload(key: CsolutionApiV3.DocumentKey): Promise<void> {
        await this.downloads.get(JSON.stringify([key.parent, key.name]))?.catch(() => {});
    }

    async removeLocalCopy(key: CsolutionApiV3.DocumentKey): Promise<boolean> {
        await this.waitForDownload(key);
        return this.update(() => {
            const doc = this.findDocument(key);
            if (!doc || !this.hasLocalCopy(doc)) {
                return false;
            }
            fsUtils.deleteDirectory(path.dirname(doc.path!));
            doc.path = undefined;
            doc.documentError = undefined;
            return true;
        }, key);
    }

    async removeDocument(key: CsolutionApiV3.DocumentKey): Promise<boolean> {
        await this.waitForDownload(key);
        return this.update(() => {
            const doc = this.findDocument(key);
            if (doc?.mode !== 'user') {
                return false;
            }
            const folder = doc.indexDir;
            if (folder && pathIsAncestor(this.managedRoot, folder) && fsUtils.fileExists(folder)
                && pathsEqual(folder, path.dirname(doc.getDestinationPath(doc.path ?? 'document.pdf')))
                && (!doc.path || pathsEqual(doc.path, doc.getDestinationPath()))) {
                fsUtils.deleteDirectory(folder);
            }
            doc.remove();
            return true;
        }, key);
    }

    private addBook(
        parentId: string | undefined,
        parentTag: string,
        name: string | undefined,
        title: string | undefined,
        category?: string,
        docPath?: string,
    ): IDocRef | undefined {
        if (!parentId || !name) {
            return undefined;
        }
        let existing = this.file.getDoc(name, parentId, parentTag);
        if (existing) {
            return existing;
        }
        if (docPath !== undefined) {
            name = docPath;
        }
        existing = this.file.getDoc(name, parentId, parentTag);
        if (existing) {
            return existing;
        }
        const doc = this.file.ensureDoc(name, parentId, parentTag);
        doc.title = title;
        doc.category = category;
        doc.path = docPath;
        return doc;
    }
}

export const DocManager = constructor<typeof DocManagerImpl, DocManager>(DocManagerImpl);
