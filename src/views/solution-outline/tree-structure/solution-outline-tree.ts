/**
 * Copyright 2024-2026 Arm Limited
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
import { CSolution } from '../../../solutions/csolution';
import path from 'path';
import * as fsUtils from '../../../utils/fs-utils';
import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import * as manifest from '../../../manifest';
import { HardwareItemBuilder } from './solution-outline-hardware-item';
import { ProjectItemsBuilder } from './solution-outline-project-items';
import { getFileNameNoExt } from '../../../utils/path-utils';
import { CProjectYamlFile } from '../../../solutions/files/cproject-yaml-file';
import { SolutionOutlineItemBuilder } from './solution-outline-item-builder';
import { cbuildCore } from '../../../doc-manager/arm-docs';

export class SolutionOutlineTree extends SolutionOutlineItemBuilder {

    public createTree(): COutlineItem {
        const rootItem = new COutlineItem('solution');

        if (!this.csolution) {
            this.addLoadError(rootItem);
            return rootItem;
        }

        if (this.csolution.solutionPath) {
            this.addSolutionNode(rootItem, this.csolution);
        }

        const treeNodeItems = this.csolution.cbuildYmlRoot.size > 0
            ? this.processBuildFiles(rootItem, this.csolution)
            : this.createProjectsFromCsolution(rootItem, this.csolution);

        if (treeNodeItems.length === 0) {
            this.addLoadError(rootItem);
        }

        this.addNodeItems(rootItem, treeNodeItems);
        return rootItem;
    }

    private addSolutionNode(parent: COutlineItem, solution: CSolution): void {
        const node = parent.createChild('solution');
        node.setAttribute('label', `Solution: ${solution.solutionName}`);
        node.setAttribute('iconPath', 'root-folder');
        node.setAttribute('resourcePath', solution.solutionPath);
        node.setAttribute('docParentId', 'active');
        node.setAttribute('docParentTag', 'solution');
        node.setAttribute('docSolutionPath', solution.solutionPath);
        node.addFeature('docParent');
        for (const book of this.docManager?.getSolutionBooks(solution.solutionPath) ?? []) {
            this.createBookNode(node, book);
        }
        node.setAttribute('expandable', node.getChildren().length ? '2' : '0');
    }

    private addLoadError(rootItem: COutlineItem): void {
        this.createErrorNode(rootItem, 'Solution could not be loaded', 'Solution could not be loaded');
    }

    private createErrorNode(rootItem: COutlineItem, message: string, description: string): COutlineItem {
        const errorItem = new COutlineItem(message, rootItem);
        errorItem.setAttribute('iconPath', 'error');
        errorItem.setAttribute('description', description);
        rootItem.addChild(errorItem);
        return rootItem;
    }

    private createProjectsFromCsolution(rootItem: COutlineItem, csolution: CSolution): COutlineItem[] {
        const projectItems: COutlineItem[] = [];
        // no build files are available (yet)
        for (const cprojectYml of csolution.projects.values()) {
            if (cprojectYml) {
                projectItems.push(this.createProjectNode(rootItem, cprojectYml));
            }
        }
        COutlineItem.sortTreeNodesByLabel(projectItems);
        return projectItems;
    }

    private addNodeItems(rootItem: COutlineItem, treeNodeItems: COutlineItem[]): void {
        for (const item of treeNodeItems) {
            rootItem.addChild(item);
        }
    }

    private processBuildFiles(parent: COutlineItem, csolution: CSolution): COutlineItem[] {
        const hardwareTreeNode: Map<string, COutlineItem> = new Map();
        let treeNodes: COutlineItem[] = [];
        const projectsTreeNode: COutlineItem[] = [];
        const hardwareTreeItem = new HardwareItemBuilder(csolution, this.rpcData, this.docManager);
        const cores = Array.from(csolution.cbuildYmlRoot.values(), build => cbuildCore(build.getChildItem()));

        for (const cbuildYml of csolution.cbuildYmlRoot) {
            const cbuild = cbuildYml[1].getChildItem();
            const cprojectYml = csolution.getCprojectForCbuild(cbuild, true);
            if (cprojectYml) {
                // add project nodes
                const projectTreeNode = this.createProjectNode(parent, cprojectYml, cbuild);
                projectsTreeNode.push(projectTreeNode);
            }
            // add hardware nodes
            hardwareTreeItem.createHardwareNodes(csolution, cbuild, hardwareTreeNode, cores);
        }
        const hardwareTreeNodes = [...hardwareTreeNode.values()];
        const cdefaultTreeNode = this.createCdefaultNode(parent, csolution);
        COutlineItem.sortTreeNodesByLabel(projectsTreeNode);
        treeNodes = cdefaultTreeNode
            ? [...hardwareTreeNodes, cdefaultTreeNode, ...projectsTreeNode]
            : [...hardwareTreeNodes, ...projectsTreeNode];
        return treeNodes;
    }

    private createProjectNode(parent: COutlineItem, cprojectFile: CProjectYamlFile, cbuild?: CTreeItem): COutlineItem {
        const cproject = cprojectFile.topItem;
        const projectType = cprojectFile.projectType;
        const absolutePath = cproject?.rootFileName ?? '';
        const projectFile = path.basename(absolutePath);
        const projectName = getFileNameNoExt(projectFile);
        const context = cbuild?.getValueAsString('context');
        const project = context ? context : projectName;

        // create project node
        const cprojectItem = this.createProjectItem(parent, project, absolutePath, projectType);

        // add children
        if (cproject) {
            const projectItems = new ProjectItemsBuilder(this.csolution, this.rpcData, this.docManager, context);
            projectItems.addProjectChildren(this.csolution, cprojectItem, cprojectFile, cbuild);
        } else {
            cprojectItem.setAttribute('description', 'error loading project');
        }

        return cprojectItem;
    }

    private createProjectItem(parent: COutlineItem, project: string, absolutePath: string, projectType?: string): COutlineItem {
        const cprojectItem = new COutlineItem('project', parent);

        cprojectItem.setAttribute('label', project);
        cprojectItem.setAttribute('expandable', '2');
        cprojectItem.setAttribute('type', 'projectFile');
        cprojectItem.setAttribute('iconPath', 'file-submodule');
        cprojectItem.addFeature(`${manifest.PROJECT_CONTEXT}${absolutePath}`);
        cprojectItem.setAttribute('resourcePath', absolutePath);
        cprojectItem.setAttribute('projectUri', absolutePath);

        // Add West-specific features
        if (projectType === 'West') {
            // Check for prj.conf and set path
            const prjConfPath = this.findPrjConfPath(absolutePath);
            if (prjConfPath) {
                cprojectItem.setAttribute('prjConfPath', prjConfPath);
            }
        } else if (projectType === 'CMake') {
            const prjCmakePath = this.findProjectFilePath(absolutePath, 'CMakeLists.txt');
            if (prjCmakePath) {
                cprojectItem.setAttribute('prjCmakePath', prjCmakePath);
            }
        }

        if (projectType) {
            cprojectItem.setAttribute('description', `(${projectType})`);
            cprojectItem.setAttribute('tooltip', `- Project type: \` ${projectType} \``);
        } else {
            cprojectItem.setAttribute('tooltip', `- File: \` ${absolutePath} \``);
        }
        return cprojectItem;
    }

    private findPrjConfPath(projectPath: string): string | undefined {
        return this.findProjectFilePath(projectPath, 'prj.conf');
    }

    private findProjectFilePath(projectPath: string, fileName: string): string | undefined {
        const appPath = path.dirname(projectPath);
        const projectFilePath = path.join(appPath, fileName);

        if (fsUtils.fileExists(projectFilePath)) {
            return projectFilePath;
        }
        return undefined;
    }

    private createCdefaultNode(parent: COutlineItem, csolution: CSolution): COutlineItem | undefined {
        const buildIdxItem = csolution.cbuildIdxFile?.topItem;
        const cdefaultPath = buildIdxItem?.getValue('cdefault');
        if (!cdefaultPath) {
            return undefined;
        }

        const expandedPath = this.expandString(cdefaultPath);
        const resolvedPath = path.normalize(
            path.isAbsolute(expandedPath) ? expandedPath : (buildIdxItem?.resolvePath(expandedPath) ?? expandedPath)
        );
        if (!fsUtils.fileExists(resolvedPath)) {
            return undefined;
        }

        const cdefaultItem = new COutlineItem('cdefault', parent);
        cdefaultItem.setAttribute('label', 'cdefault');
        cdefaultItem.setAttribute('expandable', '0');
        cdefaultItem.setAttribute('type', 'cdefaultFile');
        cdefaultItem.setAttribute('iconPath', 'symbol-file');
        cdefaultItem.setAttribute('resourcePath', resolvedPath);
        return cdefaultItem;
    }
}
