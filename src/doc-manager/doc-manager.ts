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

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { constructor } from '@open-cmsis-pack/cmsis-common/constructor';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';
import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { Disposable, Event, EventEmitter, RelativePattern } from 'vscode';
import { expandRootVars, getCmsisPackRoot, getFileNameNoExt, pathIsAncestor, pathsEqual } from '../utils/path-utils';
import * as fsUtils from '../utils/fs-utils';
import { splitPackId } from '../data-manager/pack-data';
import { DocsYamlFile, getDocParentId, getWebLocationType, IDocRef, localDocumentPath, localSourceId, managedDocsRoot } from './docs-yaml-file';
import { ArmDocs, armDocName, armDocRef, cbuildCore } from './arm-docs';
import { DocDownload } from './doc-download';
import type { CsolutionApiV3 } from '../../api/csolution';
import type { Device } from '../json-rpc/csolution-rpc-client';
import { documentKey, documentInfo, DocumentFailure } from './document-info';
import { FileWatcherProvider } from '../vscode-api/file-watcher-provider';

type DeviceDocumentInfo = Pick<Device, 'ADI' | 'npu'>;

export type DocumentConfirmation = (existingPaths: readonly string[]) => Promise<boolean>;
const MISSING_LOCAL_DOCUMENT = 'File not exists';

class DocumentInventory {
    readonly file: DocsYamlFile;
    readonly cancellation?: AbortController;
    pendingUpdate: Promise<unknown> = Promise.resolve();
    readonly downloads = new Map<string, Promise<IDocRef>>();

    constructor(fileName?: string, readonly solution?: { readonly path: string }) {
        this.file = new DocsYamlFile(fileName);
        this.cancellation = solution ? new AbortController() : undefined;
    }

    get managedRoot(): string {
        return managedDocsRoot(this.file.fileName, this.solution !== undefined);
    }
}

export interface DocManager {
    readonly file: DocsYamlFile;
    readonly onDidChangeDocuments: Event<CsolutionApiV3.DocumentsChangeEvent>;
    dispose(): void;
    initialize(docsDirectory: string): Promise<ETextFileResult>;
    setActiveSolution(solutionPath?: string): Promise<void>;
    readonly activeSolution: { readonly path: string } | undefined;
    getSolutionBooks(solutionPath: string): readonly IDocRef[];
    getDocument(name: string, parentId: string, parentTag: string): IDocRef | undefined;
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
    private readonly globalInventory = new DocumentInventory();
    private activeInventory?: DocumentInventory;
    private solutionWatcher?: Disposable;
    private readonly changeEmitter = new EventEmitter<CsolutionApiV3.DocumentsChangeEvent>();
    public readonly onDidChangeDocuments = this.changeEmitter.event;

    private readonly armDocs: ArmDocs;

    constructor(catalogFileName?: string, private readonly downloader = new DocDownload(), private readonly fileWatcher?: FileWatcherProvider) {
        this.armDocs = new ArmDocs(catalogFileName);
    }

    dispose(): void {
        this.solutionWatcher?.dispose();
        this.activeInventory?.cancellation?.abort();
        this.activeInventory = undefined;
        this.changeEmitter.dispose();
    }

    get file(): DocsYamlFile { return this.globalInventory.file; }
    get activeSolution(): { readonly path: string } | undefined { return this.activeInventory?.solution; }

    async setActiveSolution(solutionPath?: string): Promise<void> {
        if (this.activeSolution?.path === solutionPath) {
            return;
        }
        this.solutionWatcher?.dispose();
        this.solutionWatcher = undefined;
        this.activeInventory?.cancellation?.abort();
        this.activeInventory = undefined;
        if (!solutionPath) {
            this.changeEmitter.fire({});
            return;
        }

        const directory = path.dirname(solutionPath);
        const stem = getFileNameNoExt(solutionPath);
        const inventory = new DocumentInventory(path.join(directory, '.cmsis', `${stem}.docs.yml`), { path: solutionPath });
        this.activeInventory = inventory;
        const refresh = (changedPath: string) => {
            if (this.activeInventory === inventory && (pathsEqual(changedPath, inventory.file.fileName)
                || pathIsAncestor(inventory.managedRoot, changedPath))) {
                void this.refreshInventory(inventory, changedPath).catch(console.error);
            }
        };
        this.solutionWatcher = this.fileWatcher?.watchFiles(new RelativePattern(directory, '.cmsis/{*.docs.yml,docs/**/*}'), {
            onCreate: refresh, onChange: refresh, onDelete: refresh,
        });
        await this.refreshInventory(inventory);
    }

    getSolutionBooks(solutionPath: string): readonly IDocRef[] {
        const inventory = this.activeInventory;
        return inventory?.solution?.path === solutionPath ? inventory.file.getDocs('active', 'solution') : [];
    }

    getDocument(name: string, parentId: string, parentTag: string): IDocRef | undefined {
        const file = parentTag === 'solution' ? this.activeInventory?.file : this.file;
        return file?.getDoc(name, parentId, parentTag);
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
        return this.migrateLegacyCopies(true);
    }

    private async migrateLegacyCopies(initialize = false): Promise<ETextFileResult> {
        const docs = this.file.getDocParents().flatMap(parent => parent.docs);
        // Determine ownership before detaching any references. Never move an external or bundled file.
        const legacy = docs.filter(doc => doc.path && pathIsAncestor(this.globalInventory.managedRoot, doc.path)
            && pathsEqual(doc.path, doc.getLegacyDestinationPath()));
        if (!legacy.length) {
            return initialize ? this.file.save() : ETextFileResult.Unchanged;
        }
        const shared = new Set(legacy.filter(doc => docs.some(other => other !== doc && pathsEqual(other.path, doc.path))));
        const copies: { source: string; destination: string }[] = [];
        let saved = false;
        try {
            for (const doc of legacy) {
                const source = doc.path!;
                if (shared.has(doc)) {
                    doc.path = undefined;
                    doc.documentError = new DocumentFailure('missing-file',
                        'Several documents shared the previous file. Download or import this document again.').error;
                    continue;
                }
                if (!fsUtils.fileExists(source) || !fsUtils.getFileStats(source).isFile()) {
                    continue;
                }
                if (!doc.isWeb()) {
                    doc.sourceId ??= localSourceId(doc.name);
                }
                const destination = doc.getDestinationPath();
                if (!pathIsAncestor(this.globalInventory.managedRoot, destination) || fsUtils.fileExists(destination)) {
                    continue;
                }
                try {
                    fsUtils.createDirectory(path.dirname(destination));
                    fsUtils.copyFile(source, destination, false);
                } catch (error) {
                    // Keep the existing reference usable if the destination is read-only or too long.
                    console.error('Failed to migrate document', source, error);
                    continue;
                }
                copies.push({ source, destination });
                doc.path = destination;
            }
            const result = await this.file.save();
            saved = result !== ETextFileResult.Error;
            return result;
        } finally {
            // Commit the inventory before retiring old files. A legacy folder may contain another document's index.
            if (!saved) {
                this.file.clear();
            }
            for (const { source, destination } of copies) {
                if (saved && docs.some(doc => !doc.isWeb() && doc.name && pathsEqual(localDocumentPath(doc.name), source))) {
                    continue;
                }
                const obsolete = saved ? source : destination;
                try {
                    fsUtils.deleteFileIfExists(obsolete);
                } catch (error) {
                    console.error('Failed to remove the redundant document copy', obsolete, error);
                }
            }
        }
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
        await this.update(this.globalInventory, () => {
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
                ? book.resolvePath(name.startsWith('file://') ? localDocumentPath(name) : expandRootVars(name))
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

    private async loadDocuments(inventory: DocumentInventory): Promise<void> {
        const { file } = inventory;
        const result = await file.load();
        if (result === ETextFileResult.Error) {
            throw new DocumentFailure('unknown', file.errors.join('; '));
        }
        if (result === ETextFileResult.NotExists) {
            file.clear();
        } else if (inventory === this.globalInventory && result === ETextFileResult.Success
            && await this.migrateLegacyCopies() === ETextFileResult.Error) {
            throw new DocumentFailure('unknown', 'Failed to save the migrated document inventory.');
        }
    }

    async refreshDocuments(changedPath?: string): Promise<void> {
        await this.refreshInventory(this.globalInventory, changedPath);
    }

    private refreshInventory(inventory: DocumentInventory, changedPath?: string): Promise<void> {
        return this.queueUpdate(inventory, async () => {
            const { file } = inventory;
            const refreshAll = !changedPath || pathsEqual(changedPath, file.fileName);
            await this.loadDocuments(inventory);
            if (inventory.solution && inventory !== this.activeInventory) {
                return;
            }
            const docs = inventory.solution ? file.getDocs('active', 'solution') : file.getDocParents().flatMap(parent => parent.docs);
            const affected = docs.filter(doc => refreshAll || (doc.path && changedPath
                && (pathsEqual(changedPath, doc.path) || pathIsAncestor(changedPath, doc.path))));
            for (const doc of affected) {
                this.checkLocalPath(doc);
            }
            if (file.isModified() && (!inventory.solution || file.exists())) {
                await this.saveDocuments(inventory);
            }
            if (inventory.solution && inventory !== this.activeInventory) {
                return;
            }
            if (refreshAll) {
                this.changeEmitter.fire({});
            } else if (affected.length) {
                this.changeEmitter.fire({ documents: affected.map(doc => documentKey(doc.parentId, doc.parentTag, doc.name)) });
            }
        });
    }

    async getDocuments(target: CsolutionApiV3.DocumentTarget, device?: DeviceDocumentInfo): Promise<CsolutionApiV3.DocumentInfo[]> {
        if (target.solution === 'active') {
            const inventory = this.activeInventory;
            if (!inventory) {
                return [];
            }
            return this.queueUpdate(inventory, async () => {
                await this.loadDocuments(inventory);
                return inventory === this.activeInventory ? inventory.file.getDocs('active', 'solution').map(documentInfo) : [];
            });
        }
        await this.globalInventory.pendingUpdate;
        await this.loadDocuments(this.globalInventory);
        return this.uniqueBooks([
            ...this.file.getDocs(getDocParentId(target.device, 'device') ?? '', 'device'),
            ...this.file.getDocs(target.board ?? '', 'board'),
            ...this.armBooksForCores(target.cores ?? [], target.device ? this.getDeviceDocumentIds(target.device, device) : []),
        ]).map(documentInfo);
    }

    private uniqueBooks(books: readonly IDocRef[]): IDocRef[] {
        const preferBy = (items: readonly IDocRef[], key: (book: IDocRef) => string | undefined) => {
            const selected = new Map<string | IDocRef, IDocRef>();
            for (const book of items) {
                const id = key(book) ?? book;
                const current = selected.get(id);
                if (!current || this.bookPreference(book) > this.bookPreference(current)) {
                    selected.set(id, book);
                }
            }
            return [...selected.values()];
        };
        const byUrl = preferBy(books, book => book.isWeb() ? book.name : undefined);
        return preferBy(byUrl, book => {
            const source = book.path || (!book.isWeb() && book.mode !== 'user' && book.name);
            const file = source ? localDocumentPath(source) : undefined;
            return process.platform === 'win32' ? file?.toLowerCase() : file;
        });
    }

    private bookPreference(book: IDocRef): number {
        const location = book.locationType;
        // Keep the original source path for pack matching. A downloaded or imported copy can live elsewhere.
        const localName = book.isWeb() ? undefined : localDocumentPath(book.name);
        const localPath = book.path ? expandRootVars(book.path) : book.mode === 'user' ? undefined : localName;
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

    private update<T>(inventory: DocumentInventory, operation: () => T | Promise<T>, key?: CsolutionApiV3.DocumentKey,
        copyChanged = false, rollback?: () => void): Promise<T> {
        return this.queueUpdate(inventory, async () => {
            await this.loadDocuments(inventory);
            this.checkActive(inventory);
            const value = await operation();
            let saved: ETextFileResult;
            try {
                this.checkActive(inventory);
                saved = await this.saveDocuments(inventory);
            } catch (error) {
                rollback?.();
                throw error;
            }
            if (saved === ETextFileResult.Success || copyChanged) {
                this.changeEmitter.fire(key ? { documents: [{ parent: key.parent, name: key.name }] } : {});
            }
            return value;
        });
    }

    private async saveDocuments(inventory: DocumentInventory): Promise<ETextFileResult> {
        const { file } = inventory;
        if (inventory.solution && !file.exists() && file.getDocs('active', 'solution').length === 0) {
            return ETextFileResult.Unchanged;
        }
        const saved = await file.save();
        if (saved === ETextFileResult.Error) {
            const message = file.errors.join('; ');
            if (inventory.solution) {
                file.clear();
                await file.load();
            }
            throw new DocumentFailure('unknown', message);
        }
        return saved;
    }

    private queueUpdate<T>(inventory: DocumentInventory, operation: () => Promise<T>): Promise<T> {
        const result = inventory.pendingUpdate.then(operation);
        inventory.pendingUpdate = result.catch(() => {});
        return result.catch(error => {
            if (error instanceof DocumentFailure) {
                throw error;
            }
            throw new DocumentFailure('unknown', error instanceof Error ? error.message : String(error));
        });
    }

    private inventoryFor(parent: CsolutionApiV3.DocumentParent): DocumentInventory {
        if (!('solution' in parent)) {
            return this.globalInventory;
        }
        if (parent.solution !== 'active' || !this.activeInventory) {
            throw new DocumentFailure('unknown', 'Activate a solution to manage its documents.');
        }
        return this.activeInventory;
    }

    private checkActive(inventory: DocumentInventory): void {
        if (inventory.solution && inventory !== this.activeInventory) {
            throw new DocumentFailure('cancelled', 'The active solution changed.');
        }
    }

    private findDocument(inventory: DocumentInventory, { parent, name }: CsolutionApiV3.DocumentKey): IDocRef | undefined {
        const [[tag, id]] = Object.entries(parent);
        return inventory.file.getDoc(name, id, tag);
    }

    private requireDocument(inventory: DocumentInventory, key: CsolutionApiV3.DocumentKey): IDocRef {
        const doc = this.findDocument(inventory, key);
        if (!doc) {
            throw new DocumentFailure('missing-file', `Unknown document: ${key.name}`);
        }
        return doc;
    }

    async addDocument(parent: CsolutionApiV3.DocumentParent, source: string, options: CsolutionApiV3.AddDocumentOptions = {}, confirm?: DocumentConfirmation): Promise<IDocRef> {
        const inventory = this.inventoryFor(parent);
        const { file } = inventory;
        const [[tag, id]] = Object.entries(parent);
        const parentId = getDocParentId(id, tag);
        if (!parentId || !source) {
            throw new DocumentFailure('unknown', 'A document parent and source are required.');
        }
        const web = !!getWebLocationType(source);
        let name: string;
        try {
            name = web ? source : localDocumentPath(source);
        } catch (error) {
            throw new DocumentFailure('unknown', error instanceof Error ? error.message : String(error));
        }
        const key = documentKey(parentId, tag, name);
        let newCopy: string | undefined;
        return this.update(inventory, async () => {
            let doc: IDocRef;
            if (web) {
                const arm = tag === 'common' ? armDocRef(name) : undefined;
                if (tag === 'common' && !arm) {
                    throw new DocumentFailure('unknown', 'Expected an Arm documentation URL.');
                }
                doc = file.ensureDoc(name, parentId, tag);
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
                const docs = file.getDocs(parentId, tag);
                const existing = docs.find(item => !item.isWeb() && pathsEqual(localDocumentPath(item.name), name))
                    ?? docs.find(item => pathsEqual(item.path, name));
                const candidate = new DocsYamlFile(file.fileName).ensureDoc(existing?.name ?? name, parentId, tag);
                candidate.mode = 'user';
                if (!candidate.isWeb()) {
                    candidate.sourceId = existing?.sourceId ?? localSourceId(candidate.name);
                }
                const sameCopy = existing && (existing.mode === 'user' || existing.isWeb())
                    && pathsEqual(existing.path, name) && fsUtils.fileExists(name);
                const reuse = existing?.mode === 'user' && !options.overwrite && !confirm && fsUtils.fileExists(existing.path);
                let destination = existing?.path;
                if (!sameCopy && !reuse) {
                    const target = inventory.solution ? candidate.getDestinationPath(name) : undefined;
                    const createsCopy = target && !pathsEqual(name, target) && !fsUtils.fileExists(target);
                    destination = await this.copyDocument(inventory, candidate, name, !!options.overwrite, confirm);
                    if (createsCopy) {
                        newCopy = destination;
                    }
                }
                doc = existing ?? file.ensureDoc(name, parentId, tag);
                doc.sourceId = candidate.sourceId;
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
        }, key, !web, () => fsUtils.deleteFileIfExists(newCopy));
    }

    async downloadDocument(key: CsolutionApiV3.DocumentKey, options: CsolutionApiV3.DownloadOptions = {}, confirm?: DocumentConfirmation): Promise<IDocRef> {
        const inventory = this.inventoryFor(key.parent);
        const id = JSON.stringify([key.parent, key.name]);
        const active = inventory.downloads.get(id);
        if (active) {
            return active;
        }
        const transfer = this.download(inventory, key, options, confirm).finally(() => inventory.downloads.delete(id));
        inventory.downloads.set(id, transfer);
        return transfer;
    }

    private async download(inventory: DocumentInventory, key: CsolutionApiV3.DocumentKey,
        options: CsolutionApiV3.DownloadOptions, confirm?: DocumentConfirmation): Promise<IDocRef> {
        await inventory.pendingUpdate;
        await this.loadDocuments(inventory);
        this.checkActive(inventory);
        const doc = this.requireDocument(inventory, key);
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
                    return this.update(inventory, () => {
                        const current = this.requireDocument(inventory, key);
                        current.path = destination;
                        return current;
                    }, key);
                }
            }
            this.checkActive(inventory);
            const downloadOptions = inventory.cancellation ? { ...options, signal: inventory.cancellation.signal } : options;
            const edition = await this.downloader.downloadDocument(doc.downloadUrl, destination, true, doc.parentTag === 'common' ? doc.id : undefined, downloadOptions);
            return await this.update(inventory, () => {
                const current = this.requireDocument(inventory, key);
                current.path = destination;
                current.setValue('resolved-version', edition?.resolvedVersion).setValue('version-label', edition?.versionLabel);
                return current;
            }, key, true);
        } catch (error) {
            this.checkActive(inventory);
            const failure = error instanceof DocumentFailure ? error : new DocumentFailure(
                error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'network',
                error instanceof Error ? error.message : String(error ?? 'Download failed'), doc.name);
            if (failure.error.kind !== 'cancelled') {
                await this.update(inventory, () => {
                    const current = this.findDocument(inventory, key);
                    if (current) {
                        current.documentError = failure.error;
                    }
                }, key);
            }
            throw failure;
        }
    }

    async importDocument(key: CsolutionApiV3.DocumentKey, localPath: string, options: { overwrite?: boolean } = {}, confirm?: DocumentConfirmation): Promise<IDocRef> {
        const inventory = this.inventoryFor(key.parent);
        await this.waitForDownload(inventory, key);
        return this.update(inventory, async () => {
            const doc = this.requireDocument(inventory, key);
            if (!doc.isWeb()) {
                throw new DocumentFailure('unknown', 'Import requires a document URL.');
            }
            doc.path = await this.copyDocument(inventory, doc, localPath, !!options.overwrite, confirm);
            return doc;
        }, key, true);
    }

    private async copyDocument(inventory: DocumentInventory, doc: IDocRef, localPath: string,
        overwrite: boolean, confirm?: DocumentConfirmation): Promise<string> {
        const source = localDocumentPath(localPath);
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
        this.checkActive(inventory);
        fsUtils.createDirectory(path.dirname(destination));
        fsUtils.copyFile(source, destination);
        return destination;
    }

    async requestDocument(key: CsolutionApiV3.DocumentKey, request: CsolutionApiV3.DocumentRequest): Promise<IDocRef> {
        const inventory = this.inventoryFor(key.parent);
        return this.update(inventory, () => {
            const doc = this.requireDocument(inventory, key);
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
        const inventory = this.inventoryFor(key.parent);
        await this.update(inventory, () => { this.requireDocument(inventory, key).requested = undefined; }, key);
    }

    hasLocalCopy(doc: IDocRef): boolean {
        const inventory = doc.parentTag === 'solution' ? this.activeInventory : this.globalInventory;
        return !!inventory && this.hasManagedWebCopy(inventory, doc);
    }

    private hasManagedWebCopy(inventory: DocumentInventory, doc: IDocRef): boolean {
        if (!doc.isWeb() || !fsUtils.fileExists(doc.path)) {
            return false;
        }
        try {
            return pathIsAncestor(inventory.managedRoot, doc.path) && pathsEqual(doc.path, doc.getDestinationPath())
                && fsUtils.getFileStats(doc.path).isFile();
        } catch {
            return false;
        }
    }

    private async waitForDownload(inventory: DocumentInventory, key: CsolutionApiV3.DocumentKey): Promise<void> {
        await inventory.downloads.get(JSON.stringify([key.parent, key.name]))?.catch(() => {});
    }

    async removeLocalCopy(key: CsolutionApiV3.DocumentKey): Promise<boolean> {
        const inventory = this.inventoryFor(key.parent);
        await this.waitForDownload(inventory, key);
        return this.update(inventory, () => {
            const doc = this.findDocument(inventory, key);
            if (!doc || !this.hasManagedWebCopy(inventory, doc)) {
                return false;
            }
            fsUtils.deleteDirectory(path.dirname(doc.path!));
            doc.path = undefined;
            doc.documentError = undefined;
            return true;
        }, key);
    }

    async removeDocument(key: CsolutionApiV3.DocumentKey): Promise<boolean> {
        const inventory = this.inventoryFor(key.parent);
        await this.waitForDownload(inventory, key);
        let stagedFolder: { original: string; temporary: string } | undefined;
        const removed = await this.update(inventory, () => {
            const doc = this.findDocument(inventory, key);
            if (doc?.mode !== 'user') {
                return false;
            }
            const folder = doc.indexDir;
            if (folder && pathIsAncestor(inventory.managedRoot, folder) && fsUtils.fileExists(folder)
                && pathsEqual(folder, path.dirname(doc.getDestinationPath(doc.path ?? 'document.pdf')))
                && (!doc.path || pathsEqual(doc.path, doc.getDestinationPath()))) {
                if (inventory.solution) {
                    const temporary = `${folder}.removing-${randomUUID()}`;
                    fsUtils.renameFile(folder, temporary);
                    stagedFolder = { original: folder, temporary };
                } else {
                    fsUtils.deleteDirectory(folder);
                }
            }
            doc.remove();
            return true;
        }, key, false, () => {
            if (stagedFolder) {
                fsUtils.renameFile(stagedFolder.temporary, stagedFolder.original);
            }
        });
        if (stagedFolder) {
            fsUtils.deleteDirectory(stagedFolder.temporary);
        }
        return removed;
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
        if (docPath) {
            doc.sourceId = localSourceId(docPath);
        }
        doc.title = title;
        doc.category = category;
        doc.path = docPath;
        return doc;
    }
}

export const DocManager = constructor<typeof DocManagerImpl, DocManager>(DocManagerImpl);
