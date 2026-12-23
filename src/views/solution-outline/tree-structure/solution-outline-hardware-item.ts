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

import { COutlineItem } from './solution-outline-item';
import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import path from 'path';
import { FileItemBuilder } from './solution-outline-file-item';
import { CSolution } from '../../../solutions/csolution';
import { SolutionOutlineItemBuilder } from './solution-outline-item-builder';
import { buildPackOverviewLink } from './pack-tooltip';
import { deviceInfoFor } from '../../../solutions/solution-rpc-data';

export class HardwareItemBuilder extends SolutionOutlineItemBuilder {

    public createHardwareNodes(
        csolution: CSolution,
        cbuild?: CTreeItem,
        hardwareTreeNodes = new Map<string, COutlineItem>(),
        cores?: readonly string[],
    ): Map<string, COutlineItem> {
        this.addHardwareNode(hardwareTreeNodes, csolution, true, cbuild, cores);
        this.addHardwareNode(hardwareTreeNodes, csolution, false, cbuild, cores);

        return hardwareTreeNodes;
    }

    private addHardwareNode(hardwareTreeNodes: Map<string, COutlineItem>, csolution: CSolution, isBoard: boolean, cbuild?: CTreeItem, cores?: readonly string[]): void {
        const hardwareType = isBoard ? 'board' : 'device';
        const hardwareName = isBoard ? csolution.getBoardName() : csolution.getDeviceNameWithVendor();
        if (!hardwareName) {
            return;
        }

        let hardwareItem = hardwareTreeNodes.get(hardwareName);
        if (hardwareItem && isBoard) {
            return;
        }
        if (!hardwareItem) {
            hardwareItem = this.createHardwareNode(hardwareName, isBoard, csolution);
            hardwareTreeNodes.set(hardwareName, hardwareItem);
        }

        this.createDbgConfigNode(hardwareItem, isBoard, cbuild);

        const device = isBoard ? undefined : deviceInfoFor(this.rpcData?.device, hardwareName);
        for (const doc of this.docManager?.getBooks(hardwareName, hardwareType, cbuild ?? csolution.getCbuildTop(), device, cores) ?? []) {
            this.createBookNode(hardwareItem, doc);
        }
        hardwareItem.getChildren().sort((a, b) =>
            Number(a.getTag() === 'book') - Number(b.getTag() === 'book')
            || (a.getAttribute('label') ?? '').localeCompare(b.getAttribute('label') ?? ''));
    }

    private createHardwareNode(hardwareName: string, isBoard: boolean, csolution: CSolution): COutlineItem {
        const boardPackName = csolution.getBoardPack();
        const devicePackName = csolution.getDevicePack();
        const hardwarePackName = isBoard ? boardPackName : devicePackName;

        const tooltip =
            `- ${isBoard ? 'board' : 'device'}: \`${hardwareName}\`\n` +
            `- from pack: \`${hardwarePackName}\`${buildPackOverviewLink(hardwarePackName)}`;

        const parentTag = isBoard ? 'board' : 'device';
        const hardwareItem = new COutlineItem(parentTag);
        hardwareItem.setAttribute('hardwareName', hardwareName);
        hardwareItem.addFeature('docParent');
        hardwareItem.setAttribute('label', `${isBoard ? 'Board' : 'Device'}: ${hardwareName}`);
        hardwareItem.setAttribute('expandable', '1');
        hardwareItem.setAttribute('iconPath', isBoard ? 'circuit-board' : 'chip');
        hardwareItem.setAttribute('tooltip', tooltip);

        return hardwareItem;
    }

    private createDbgConfigNode(hardwareItem: COutlineItem, isBoard: boolean, cbuild?: CTreeItem) {
        if (!cbuild || isBoard) {
            return;
        }

        const dbgConfig = cbuild.getChild('dbgconf');
        if (!dbgConfig) {
            return;
        }

        const children = dbgConfig.getGrandChildren();
        if (!children || children.length === 0) {
            return;
        }

        const file = children.find(child => child.getTag() === 'file');
        if (!file) {
            return;
        }

        const fileName = file.getText() ?? '';
        const filePath = file.resolvePath(fileName);
        if (hardwareItem.getChildren().some(item => item.getTag() === 'file'
            && item.getAttribute('resourcePath') === filePath)) {
            return;
        }
        const dbgConfFile = path.basename(fileName);
        const dbgConfigEntry = file.getParent();

        const dbgconfFileItem = hardwareItem.createChild('file');
        dbgconfFileItem.setAttribute('label', dbgConfFile);
        dbgconfFileItem.setAttribute('expandable', '0');
        dbgconfFileItem.setAttribute('resourcePath', filePath);
        dbgconfFileItem.setAttribute('tooltip', `\`${filePath}\``);
        dbgconfFileItem.addFeature('file');

        // add merge feature for dbgconf node
        const fileItem = new FileItemBuilder(this.csolution, this.rpcData, this.docManager, this.context);
        fileItem.addMergeFeature(dbgConfigEntry ?? file, dbgconfFileItem);
    }
}
