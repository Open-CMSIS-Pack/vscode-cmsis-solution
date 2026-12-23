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

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { constructor } from '@open-cmsis-pack/cmsis-common/constructor';
import { CTreeItem, ETreeItemKind, ITreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { CTreeItemYamlFile, ITreeItemFile } from '@open-cmsis-pack/cmsis-common/tree-item-file';
import { CTreeItemWrap, ITreeItemWrap } from '@open-cmsis-pack/cmsis-common/tree-item-wrapper';
import { comparePackIds, splitVendorNameId } from '../data-manager/pack-data';
import { splitDeviceId } from '../data-manager/device-data';
import { isWebAddress } from '../util';
import { backToForwardSlashes, expandRootVars, getCmsisPackRoot, pathIsAncestor } from '../utils/path-utils';
import type { CsolutionApiV3 } from '../../api/csolution';

export interface IDocRef extends ITreeItemWrap {
    readonly parentId: string;
    readonly parentTag: string;
    get name(): string;
    set name(value: string | undefined);
    path: string | undefined;
    get title(): string;
    set title(value: string | undefined);
    category: string | undefined;
    id: string | undefined;
    version: string | undefined;
    format: string | undefined;
    metadataUrl: string | undefined;
    readonly locationType: string;
    readonly indexDir: string | undefined;
    sourceId: string | undefined;
    readonly downloadUrl: URL;
    mode: 'user' | undefined;
    error: string | undefined;
    requested: CsolutionApiV3.DocumentInfo['requested'];
    documentError: CsolutionApiV3.DocumentError | undefined;
    getDestinationPath(localPath?: string): string;
    getLegacyDestinationPath(): string | undefined;
    isPdf(): boolean;
    isWebDoc(): boolean;
    isWeb(): boolean;
    isDownloaded(): boolean;
}

export interface IDocParent extends ITreeItemWrap {
    readonly tag: string;
    readonly id: string;
    packId: string | undefined;
    readonly docs: readonly IDocRef[];
    getDoc(name: string): IDocRef | undefined;
    getDocByPath(path: string): IDocRef | undefined;
    ensureDoc(name: string): IDocRef;
    removeDoc(name: string): boolean;
}

export interface DocsYamlFile extends ITreeItemFile {
    getDocParents(parentTag?: string): readonly IDocParent[];
    getDocParent(parentId: string, parentTag?: string): IDocParent | undefined;
    getDocs(parentId: string, parentTag?: string): readonly IDocRef[];
    getDoc(name: string, parentId: string, parentTag?: string): IDocRef | undefined;
    getDocByPath(path: string, parentId: string, parentTag?: string): IDocRef | undefined;
    findDocs(name: string, parentTag?: string): IDocRef[];

    ensureParent(parentId: string, parentTag: string, packId?: string): CTreeItem;
    ensureDoc(name: string, parentId: string, parentTag: string): IDocRef;
    removeDoc(name: string, parentId: string, parentTag?: string): boolean;
}

export function localDocumentPath(source: string): string {
    return path.resolve(expandRootVars(source.startsWith('file://') ? fileURLToPath(source) : source));
}

function parseLocalDocumentPath(source: string, expandVariables = false): path.ParsedPath {
    // The source can come from an inventory written on a different operating system.
    let file = source;
    if (source.startsWith('file://')) {
        const url = new URL(source);
        const windows = !!url.hostname || /^\/[a-z](?::|%3a)(?:\/|$)/i.test(url.pathname);
        file = fileURLToPath(url, { windows });
    }
    if (expandVariables) {
        file = expandRootVars(file);
    }
    return (path.posix.isAbsolute(file) ? path.posix : path.win32).parse(file);
}

export function managedDocsRoot(fileName: string, solution = false): string {
    const docs = path.resolve(path.dirname(fileName), 'docs');
    return solution ? path.join(docs, path.basename(fileName, '.docs.yml')) : docs;
}

// Use the path only as a registration key. The managed copy remains usable without the original.
export function localSourceId(source: string): string {
    const file = localDocumentPath(source);
    for (const [key, root] of [['pack', getCmsisPackRoot()], ['home', homedir()]]) {
        if (pathIsAncestor(root, file)) {
            return key + '/' + backToForwardSlashes(path.relative(root, file));
        }
    }
    return 'file/' + backToForwardSlashes(file);
}

export function getDocParentId(parentId?: string, parentTag?: string) {
    if (!parentId || parentTag !== 'device') {
        return parentId;
    }
    const deviceId = splitDeviceId(parentId);
    if (!deviceId) {
        return parentId;
    }
    return deviceId.vendor
        ? `${deviceId.vendor}::${deviceId.name}`
        : deviceId.name;
}

export function getWebLocationType(name: string, format?: string): 'W' | 'H' | undefined {
    const isFileUrl = name.startsWith('file://');
    if (!isWebAddress(name) && !isFileUrl) {
        return undefined;
    }
    try {
        const url = new URL(name.startsWith('www.') ? `https://${name}` : name);
        if (isFileUrl && (!url.hostname || url.hostname === 'localhost')) {
            return undefined;
        }
        if (format?.toLowerCase() === 'pdf') {
            return 'W';
        }
        const extension = url.pathname.endsWith('/') ? '' : path.posix.extname(url.pathname).toLowerCase();
        return extension && extension !== '.' && extension !== '.html' && extension !== '.htm' ? 'W' : 'H';
    } catch {
        return 'H';
    }
}

class DocRefWrap extends CTreeItemWrap implements IDocRef {
    constructor(item: ITreeItem<CTreeItem>, private readonly parent?: IDocParent) {
        super(item);
    }

    override get nameKey(): string { return 'name'; }
    get parentId(): string { return this.parent?.id ?? ''; }
    get parentTag(): string { return this.parent?.tag ?? ''; }
    get sourceId(): string | undefined { return this.getValue('source-id'); }
    set sourceId(value: string | undefined) { this.setValue('source-id', value); }
    get path(): string | undefined {
        const value = this.getValue('path');
        return value && this.parentTag === 'solution' ? this.item?.resolvePath(value) : value;
    }
    set path(value: string | undefined) {
        const fileName = this.item?.rootFileName;
        const stored = value && fileName && this.parentTag === 'solution'
            ? backToForwardSlashes(path.relative(path.dirname(fileName), value)) : value;
        this.setValue('path', stored);
        if (value) {
            this.documentError = undefined;
            this.requested = undefined;
        }
    }
    get title(): string { return this.getValue('title') || this.name || this.path || ''; }
    set title(value: string | undefined) { this.setValue('title', value); }
    get category(): string | undefined { return this.getValue('category'); }
    set category(value: string | undefined) { this.setValue('category', value); }
    get id(): string | undefined { return this.getValue('id'); }
    set id(value: string | undefined) { this.setValue('id', value); }
    get version(): string | undefined { return this.getValue('version'); }
    set version(value: string | undefined) { this.setValue('version', value); }
    get format(): string | undefined { return this.getValue('format'); }
    set format(value: string | undefined) { this.setValue('format', value); }
    get metadataUrl(): string | undefined { return this.getValue('metadataUrl'); }
    set metadataUrl(value: string | undefined) { this.setValue('metadataUrl', value); }
    get locationType(): string {
        const name = this.name || this.path || '';
        const webLocationType = getWebLocationType(name, this.format);
        if (webLocationType) {
            return webLocationType;
        }
        if (/^\$\{CMSIS_PACK_ROOT\}(?:[/\\]|$)/.test(name)) {
            return 'P';
        }
        const absoluteName = localDocumentPath(name);
        const relativeToPackRoot = path.relative(getCmsisPackRoot(), absoluteName);
        return relativeToPackRoot !== '..' && !relativeToPackRoot.startsWith(`..${path.sep}`)
            && !path.isAbsolute(relativeToPackRoot) ? 'P' : 'L';
    }
    get indexDir(): string | undefined {
        if (this.parentTag !== 'device' && this.parentTag !== 'board' && this.parentTag !== 'solution') {
            return this.legacyIndexDir;
        }
        const parent = getDocParentId(this.parentId, this.parentTag) ?? '';
        const { vendor = '', name = '' } = splitVendorNameId(parent) ?? {};
        const source = this.name || this.path || '';
        const web = getWebLocationType(source);
        const basename = this.getBasename(source, web ?? 'L');
        // This encoding is a storage contract. Never vary the length with the installation path.
        const identity = ['v1', this.parentTag, parent, web ? 'url' : 'file', web ? source : this.sourceId ?? localSourceId(source)];
        const digest = createHash('sha256').update(identity.join('\0'), 'utf8').digest('hex').slice(0, 32);
        const prefix = basename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 16) || 'index';
        const directory = `${prefix}-${digest}`;
        if (this.parentTag === 'solution' && this.item) {
            return path.join(managedDocsRoot(this.item.rootFileName, true), directory);
        }
        return this.item?.resolvePath(path.join('docs', vendor, name, directory));
    }

    private get legacyIndexDir(): string | undefined {
        if (this.parentTag === 'common') {
            return this.item?.resolvePath(path.join('docs', this.commonBasename));
        }
        const { vendor = '', name = '' } = splitVendorNameId(this.parent?.id ?? '') ?? {};
        const source = this.name || this.path || '';
        const basename = this.getBasename(source, this.locationType);
        return this.item?.resolvePath(path.join('docs', vendor, name, basename));
    }
    get downloadUrl(): URL {
        if (this.parentTag === 'common') {
            if (this.format?.toLowerCase() !== 'pdf') {
                throw new Error('Only PDF downloads are supported for common Arm documents.');
            }
            return new URL(
                `https://documentation-service.arm.com/documentation/${encodeURIComponent(this.id!)}/${encodeURIComponent(this.version!)}`,
            );
        }
        const url = new URL(this.name.startsWith('www.') ? `https://${this.name}` : this.name);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            throw new Error('Document downloads require an HTTP or HTTPS URL.');
        }
        return url;
    }
    get mode(): 'user' | undefined { return this.getValue('mode') === 'user' ? 'user' : undefined; }
    set mode(value: 'user' | undefined) { this.setValue('mode', value); }
    get error(): string | undefined { return this.getValue('error'); }
    set error(value: string | undefined) { this.setValue('error', value); }
    get requested(): CsolutionApiV3.DocumentInfo['requested'] {
        const node = this.item?.getChild('requested');
        return node ? { by: node.getValue('by') === 'user' ? 'user' : 'agent', reason: node.getValueAsString('reason'), at: node.getValueAsString('at') } : undefined;
    }
    set requested(request: CsolutionApiV3.DocumentInfo['requested']) {
        if (request) {
            const node = this.item!.createChild('requested', true);
            node.setValue('by', request.by).setValue('reason', request.reason).setValue('at', request.at);
        } else {
            this.item?.removeChild(this.item.getChild('requested'));
        }
    }
    get documentError(): CsolutionApiV3.DocumentError | undefined {
        if (!this.error) {
            return undefined;
        }
        const kind = this.getValue('error-kind') as CsolutionApiV3.DocumentError['kind'] | undefined;
        return { kind: kind ?? (this.error === 'File not exists' ? 'missing-file' : 'unknown'),
            detail: this.error, url: this.getValue('error-url'), at: this.getValue('error-at') };
    }
    set documentError(error: CsolutionApiV3.DocumentError | undefined) {
        this.error = error?.detail ?? error?.kind;
        this.setValue('error-kind', error?.kind).setValue('error-url', error?.url).setValue('error-at', error?.at);
    }
    isPdf(): boolean {
        if (!this.isWebDoc()) {
            return false;
        }
        return this.format?.toLowerCase() === 'pdf' || new URL(this.name.startsWith('www.') ? `https://${this.name}` : this.name).pathname.toLowerCase().endsWith('.pdf');
    }
    isWebDoc(): boolean { return getWebLocationType(this.name, this.format) === 'W'; }
    isWeb(): boolean { return getWebLocationType(this.name) !== undefined; }
    isDownloaded(): boolean { return this.locationType === 'W' && this.path !== undefined; }

    getDestinationPath(localPath?: string): string {
        return this.destinationPath(this.indexDir, localPath);
    }

    getLegacyDestinationPath(): string | undefined {
        if (this.parentTag !== 'device' && this.parentTag !== 'board') {
            return undefined;
        }
        try {
            return this.destinationPath(this.legacyIndexDir);
        } catch {
            // Pack files, external references and invalid legacy locations are never moved.
            return undefined;
        }
    }

    private destinationPath(directory: string | undefined, localPath?: string): string {
        if (!directory) {
            throw new Error('This document has no managed directory.');
        }
        if (this.parentTag === 'common') {
            const extension = this.locationType === 'H'
                ? path.posix.extname(this.pathComponent(parseLocalDocumentPath(localPath ?? this.path ?? '').base, 'filename'))
                : this.format === undefined ? '' : `.${this.pathComponent(this.format, 'format')}`;
            return path.join(directory, `${this.commonBasename}${extension}`);
        }
        if ((this.parentTag === 'device' || this.parentTag === 'board' || this.parentTag === 'solution')
            && (this.isWeb() || this.mode === 'user')) {
            if (this.parentTag !== 'solution') {
                const hardware = splitVendorNameId(this.parentId);
                if (this.isWeb() || hardware?.vendor !== undefined) {
                    this.pathComponent(hardware?.vendor, 'vendor');
                }
                this.pathComponent(hardware?.name, 'hardware name');
            }
            const reference = this.name || this.path || '';
            const source = getWebLocationType(reference, this.format) === 'H' ? localPath ?? this.path ?? '' : reference;
            const url = this.isWebDoc() ? this.downloadUrl : undefined;
            const fileName = url
                ? url.pathname.endsWith('/') ? undefined : decodeURIComponent(path.posix.basename(url.pathname))
                : parseLocalDocumentPath(source, true).base;
            this.pathComponent(path.basename(directory), 'basename');
            return path.join(directory, this.pathComponent(fileName, 'filename'));
        }
        throw new Error('Only common documents and board, device or solution web or user documents are supported.');
    }

    private get commonBasename(): string {
        return `${this.pathComponent(this.id, 'id')}-${this.pathComponent(this.version, 'version')}`;
    }

    private pathComponent(value: string | undefined, label: string): string {
        const component = value ?? '';

        // Reject path separators, Windows-forbidden symbols, and control characters.
        const hasInvalidCharacters = /[<>:"/\\|?*]/.test(component)
            || Array.from(component).some(character => character.charCodeAt(0) < 32);

        // Windows disallows trailing dots or spaces and reserves device names, even with extensions.
        const hasInvalidEnding = /[. ]$/.test(component);
        const isReservedName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(component);

        if (!value || hasInvalidCharacters || hasInvalidEnding || isReservedName) {
            throw new Error(`Invalid document ${label}: ${value ?? '(missing)'}`);
        }
        return value;
    }

    private getBasename(source: string, locationType: string): string {
        return locationType === 'W' || locationType === 'H'
            ? path.posix.parse(new URL(source.startsWith('www.') ? `https://${source}` : source).pathname).name || 'index'
            : parseLocalDocumentPath(source).name;
    }
}

class DocParentWrap extends CTreeItemWrap implements IDocParent {
    constructor(item: ITreeItem<CTreeItem>, public readonly tag: string) {
        super(item);
    }

    override get nameKey(): string { return this.tag; }
    get id(): string { return this.getValue(this.tag) ?? ''; }
    get packId(): string | undefined { return this.getValue('pack'); }
    set packId(value: string | undefined) {
        if (!value) {
            return;
        }
        const currentPackId = this.packId;
        if (currentPackId === value || (currentPackId !== undefined && comparePackIds(currentPackId, value) >= 0)) {
            return;
        }
        for (const doc of this.docs) {
            if (doc.mode !== 'user') {
                doc.remove();
            }
        }
        this.setValue('pack', value);
    }

    get docs(): readonly IDocRef[] {
        return (this.item?.getGrandChildren('docs') ?? []).map(item => new DocRefWrap(item, this));
    }

    getDoc(name: string): IDocRef | undefined {
        return this.docs.find(doc => doc.name === name);
    }

    getDocByPath(path: string): IDocRef | undefined {
        return this.docs.find(doc => doc.path === path);
    }

    ensureDoc(name: string): IDocRef {
        const existing = this.getDoc(name);
        if (existing) {
            return existing;
        }
        const sequence = this.item!.createChild('docs', true).setKind(ETreeItemKind.Sequence);
        const item = sequence.createChild('-').setKind(ETreeItemKind.Map);
        item.setValue('name', name);
        return new DocRefWrap(item, this);
    }

    removeDoc(name: string): boolean {
        const doc = this.getDoc(name);
        if (!doc) {
            return false;
        }
        doc.remove();
        return true;
    }
}

class DocsYamlFileImpl extends CTreeItemYamlFile implements DocsYamlFile {

    // The document manager returns inventory failures to its caller.
    protected override showErrorMessage(): void { }

    public override get fileName(): string { return super.fileName; }
    public override set fileName(value: string) {
        super.fileName = value;
        if (this.rootItem) {
            this.rootItem.rootFileName = value;
        }
    }

    public override ensureRootItem(): CTreeItem {
        const root = super.ensureRootItem();
        root.rootFileName = this.fileName;
        return root;
    }

    public override ensureTopItem(): CTreeItem {
        return super.ensureTopItem('docs');
    }

    getDocParents(parentTag?: string): readonly IDocParent[] {

        const parentTags = parentTag !== undefined ? [parentTag] : (this.topItem?.getChildren() ?? [])
            .map(item => item.getTag() ?? '')
            .filter(tag => tag.endsWith('s'))
            .map(tag => tag.slice(0, -1));
        return parentTags.flatMap(tag => (this.topItem?.getGrandChildren(`${tag}s`) ?? [])
            .flatMap(item => {
                const parentItem = item.getChild(tag);
                return parentItem ? [new DocParentWrap(item, tag)] : [];
            }));
    }

    getDocParent(parentId: string, parentTag?: string): IDocParent | undefined {
        return this.getDocParents(parentTag).find(docParent => docParent.id === parentId);
    }

    getDocs(parentId: string, parentTag?: string): readonly IDocRef[] {
        return this.getDocParents(parentTag).filter(docParent => docParent.id === parentId)
            .flatMap(docParent => docParent.docs);
    }

    getDoc(name: string, parentId: string, parentTag?: string): IDocRef | undefined {
        return this.getDocs(parentId, parentTag).find(doc => doc.name === name);
    }

    findDocs(name: string, parentTag?: string): IDocRef[] {
        return this.getDocParents(parentTag).flatMap(docParent => docParent.docs)
            .filter(doc => doc.name === name);
    }


    getDocByPath(path: string, parentId: string, parentTag?: string): IDocRef | undefined {
        return this.getDocs(parentId, parentTag).find(doc => doc.path === path);
    }

    ensureParent(parentId: string, parentTag: string, packId?: string): CTreeItem {
        let parent = this.getDocParent(parentId, parentTag);
        if (!parent) {
            const sequence = this.ensureTopItem().createChild(`${parentTag}s`, true).setKind(ETreeItemKind.Sequence);
            const item = sequence.createSequenceChildWithValue(parentTag, parentId, (itemValue, value) => itemValue === value);
            parent = new DocParentWrap(item, parentTag);
        }
        if (packId) {
            parent.packId = packId;
        }
        return parent.item as CTreeItem;
    }

    ensureDoc(name: string, parentId: string, parentTag: string): IDocRef {
        return this.getDoc(name, parentId, parentTag) ?? new DocParentWrap(this.ensureParent(parentId, parentTag), parentTag).ensureDoc(name);
    }

    removeDoc(name: string, parentId: string, parentTag?: string): boolean {
        const doc = this.getDoc(name, parentId, parentTag);
        if (!doc) {
            return false;
        }
        doc.remove();
        return true;
    }
}

export const DocsYamlFile = constructor<typeof DocsYamlFileImpl, DocsYamlFile>(DocsYamlFileImpl);
