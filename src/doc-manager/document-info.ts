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

import type { CsolutionApiV3 } from '../../api/csolution';
import type { IDocRef } from './docs-yaml-file';
import { fileExists, getFileStats } from '../utils/fs-utils';

export class DocumentFailure extends Error implements CsolutionApiV3.DocumentFailure {
    readonly error: CsolutionApiV3.DocumentError;
    constructor(kind: CsolutionApiV3.DocumentError['kind'], detail: string, url?: string) {
        super(detail);
        this.error = { kind, detail, url, at: new Date().toISOString() };
    }
}

export function documentParent(id: string, tag: string): CsolutionApiV3.DocumentParent {
    if (tag === 'device') {
        return { device: id };
    }
    if (tag === 'board') {
        return { board: id };
    }
    if (tag === 'common' && id === 'arm-docs') {
        return { common: 'arm-docs' };
    }
    if (tag === 'solution' && id === 'active') {
        return { solution: 'active' };
    }
    throw new DocumentFailure('unknown', `Unsupported document parent: ${tag} ${id}`);
}

export function documentKey(parentId: string, parentTag: string, name: string): CsolutionApiV3.DocumentKey {
    return { parent: documentParent(parentId, parentTag), name };
}

export function documentInfo(doc: IDocRef): CsolutionApiV3.DocumentInfo {
    const locations: Record<string, CsolutionApiV3.DocumentInfo['location']> = { P: 'pack', W: 'web', H: 'link', L: 'local' };
    return {
        ...documentKey(doc.parentId, doc.parentTag, doc.name),
        title: doc.title, category: doc.category, user: doc.mode === 'user', location: locations[doc.locationType],
        path: fileExists(doc.path) && getFileStats(doc.path).isFile() ? doc.path : undefined,
        folder: doc.indexDir, requested: doc.requested, error: doc.documentError,
        arm: doc.parentTag === 'common' && doc.id && doc.version ? {
            id: doc.id, version: doc.version, resolvedVersion: doc.getValue('resolved-version'), versionLabel: doc.getValue('version-label'),
        } : undefined,
    };
}
