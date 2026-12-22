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

import { CTreeItem, ITreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { CSolution } from '../../../solutions/csolution';
import { SolutionRpcData } from '../../../solutions/solution-rpc-data';
import { expandRootVars } from '../../../utils/path-utils';
import { COutlineItem } from './solution-outline-item';
import { matchesContext } from '../../../utils/context-utils';
import { DocManager } from '../../../doc-manager/doc-manager';
import { IDocRef } from '../../../doc-manager/docs-yaml-file';
import { isWebAddress } from '../../../util';

export class SolutionOutlineItemBuilder {
    constructor(
        protected csolution?: CSolution,
        protected rpcData?: SolutionRpcData,
        protected docManager?: DocManager,
        protected context?: string,
    ) { }

    protected createBookNode(parent: COutlineItem, doc: IDocRef) {
        if (parent.getChildren().some(item => item.getTag() === 'book'
            && item.getAttribute('docParentTag') === doc.parentTag
            && item.getAttribute('docParentId') === doc.parentId
            && item.getAttribute('docName') === doc.name)) {
            return;
        }

        const title = doc.title;
        if (!title) {
            return;
        }

        const localPath = doc.documentError?.kind === 'missing-file' ? undefined : doc.path;
        const filePath = localPath ?? (doc.mode === 'user' && !doc.isWeb() ? doc.path : doc.name);

        const locationType = doc.locationType;
        const tooltip = filePath ? [filePath] : [];
        if (doc.requested) {
            tooltip.push(`Requested: ${doc.requested.reason}`);
            parent.setAttribute('description', 'Document requested');
        }
        // Books without a resource URI cannot receive an error decoration.
        if (!filePath && doc.error) {
            tooltip.push(`Error: ${doc.error}`);
        }

        const bookItem = parent.createChild('book');
        bookItem.setAttribute('docSolutionPath', parent.getAttribute('docSolutionPath'));
        bookItem.setAttribute('label', title);
        if (doc.requested) {
            bookItem.setAttribute('description', 'Requested');
        }
        bookItem.setAttribute('expandable', '0');
        bookItem.setAttribute('resourcePath', filePath);
        bookItem.setAttribute('docPath', filePath);
        bookItem.setAttribute('docName', doc.name);
        bookItem.setAttribute('docParentId', doc.parentId);
        bookItem.setAttribute('docParentTag', doc.parentTag);
        bookItem.setAttribute('docLocationType', locationType);
        bookItem.setAttribute('docHasPath', localPath !== undefined ? '1' : '0');
        bookItem.setAttribute('docError', doc.error);
        bookItem.setAttribute('tooltip', tooltip.join('\n'));
        bookItem.addFeature('docFile');
        if (locationType === 'W') {
            bookItem.addFeature('webDoc');
            const isPdf = doc.isPdf();
            if (isPdf) {
                bookItem.addFeature('pdfDoc');
            }
            if (doc.error && doc.documentError?.kind !== 'timeout') {
                bookItem.addFeature('docNeedsManualAdd');
            } else if (isPdf && !localPath) {
                bookItem.addFeature('docNeedsDownload');
            }
        } else if (locationType === 'H') {
            bookItem.addFeature('webLink');
            if (doc.requested && !localPath) {
                bookItem.addFeature('docNeedsManualAdd');
            }
        }
        if (doc.mode === 'user') {
            bookItem.addFeature('userDoc');
        }
        if (this.docManager?.hasLocalCopy(doc)) {
            bookItem.addFeature('localCopy');
        }

        const useCommand = doc.parentTag === 'solution' || !filePath || isWebAddress(filePath) || !filePath.toLowerCase().endsWith('.md');
        if (useCommand) {
            bookItem.setAttribute('command', 'cmsis-csolution.openDocFile');
        }
    }

    /**
     * Expands context variables, ${CMSIS_PACK_ROOT}, and ${CMSIS_COMPILER_ROOT} to actual values
     * @param str string to expand
     * @returns expanded string
     */
    public expandString(str: string) {
        str = expandRootVars(str);
        if (!this.rpcData || !this.context || !str) {
            return str;
        }
        return this.rpcData.expandString(str, this.context);
    }

    /**
     * Applies exclusion inherited from the parent or determined by the active context.
     * @param outlineItem item to mark as excluded if needed
     * @param sourceItem original item that supplies for-context and not-for-context
     */
    protected applyContextExclusion(outlineItem: COutlineItem, sourceItem?: ITreeItem<CTreeItem>): void {
        const isParentExcluded = outlineItem.getParent()?.getAttribute('excluded') === '1';
        const isExcludedByContext = this.context
            ? !matchesContext(sourceItem, this.context)
            : false;

        if (isParentExcluded || isExcludedByContext) {
            outlineItem.setAttribute('excluded', '1');
        }
    }
}
