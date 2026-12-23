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

import { TestDataHandler } from '../../../__test__/test-data';
import { CSolution } from '../../../solutions/csolution';
import { ETextFileResult, TextFile } from '@open-cmsis-pack/cmsis-common/text-file';
import path from 'node:path';
import { SolutionOutlineTree } from './solution-outline-tree';
import { COutlineItem } from './solution-outline-item';
import { getCmsisPackRoot } from '../../../utils/path-utils';
import { toGenericString } from '@open-cmsis-pack/cmsis-common/tree-item-parser';
import * as fsUtils from '../../../utils/fs-utils';
import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { solutionRpcDataFactory, SolutionRpcDataMock } from '../../../solutions/solution-rpc-data.factory';
import { DocManager } from '../../../doc-manager/doc-manager';
import { HardwareItemBuilder } from './solution-outline-hardware-item';

describe('CSolution', () => {
    const testDataHandler = new TestDataHandler();
    let tmpSolutionDir: string;
    let cmsisPackRoot: string;
    let rpcData: SolutionRpcDataMock;
    let docManager: DocManager;


    beforeAll(async () => {
        tmpSolutionDir = testDataHandler.copyTestDataToTmp('solutions');
        cmsisPackRoot = getCmsisPackRoot();
    });


    afterAll(async () => {
        testDataHandler.dispose();
    });

    beforeEach(() => {
        rpcData = solutionRpcDataFactory();
        docManager = new DocManager();
        docManager.file.fileName = path.join(testDataHandler.tmpDir, '.docs', 'docs.yml');
    });

    const normalize = (s: string) =>
        s.replace(/\r\n/g, '\n')      // unify CRLF -> LF
            .replace(/\r/g, '\n')        // stray CR -> LF
            .replace(/[ \t]+/g, ' ')     // collapse spaces/tabs
            .trim();                     // remove leading/trailing whitespace

    function findComponentGenNodes(node: COutlineItem): COutlineItem[] {
        const results: COutlineItem[] = [];
        if (node.getAttribute('type') === 'component-gen') {
            results.push(node);
        }
        for (const child of node.getChildren() as COutlineItem[]) {
            results.push(...findComponentGenNodes(child));
        }
        return results;
    }

    function findNodeByLabel(node: COutlineItem, tag: string, label: string): COutlineItem | undefined {
        if (node.getTag() === tag && node.getAttribute('label') === label) {
            return node;
        }
        for (const child of node.getChildren() as COutlineItem[]) {
            const result = findNodeByLabel(child, tag, label);
            if (result) {
                return result;
            }
        }
        return undefined;
    }


    async function dumpOutline(tree: COutlineItem, solutionDir: string, dumpFileName: string, refFileName: string): Promise<{ dump: string; ref: string; }> {
        const res: { dump: string, ref: string } = { dump: '', ref: '' };

        const dumpFile = new TextFile(path.join(tmpSolutionDir, solutionDir, dumpFileName));
        dumpFile.text = toGenericString(tree).replaceAll(testDataHandler.tmpDir, 'TEST_DIR').replaceAll(cmsisPackRoot, '${CMSIS_PACK_ROOT}').replaceAll('\\', '/');

        let loadResult = await dumpFile.save();
        if (loadResult == (ETextFileResult.Success)) {
            res.dump = normalize(dumpFile.text);
        } else {
            res.dump = 'dump failed';
        }
        const refFile = new TextFile(path.join(tmpSolutionDir, solutionDir, refFileName));
        loadResult = await refFile.load();
        if (loadResult == (ETextFileResult.Success)) {
            res.ref = normalize(refFile.text);
        } else {
            res.ref = 'ref load failed';
        }
        return res;
    };

    it('test tree content for hardware and projects collapsed node', async () => {
        const fileName = path.join(tmpSolutionDir, 'USBD', 'USB_Device.csolution.yml');
        const csolution = new CSolution();
        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);

        const loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);
        expect(csolution.hasWestProject()).toBeFalsy();

        const cdefaultPath = csolution.cbuildIdxFile?.topItem?.getValue('cdefault');
        const hasCdefault = !!cdefaultPath && fsUtils.fileExists(
            path.isAbsolute(solutionOutlineTree.expandString(cdefaultPath))
                ? solutionOutlineTree.expandString(cdefaultPath)
                : (csolution.cbuildIdxFile?.topItem?.resolvePath(solutionOutlineTree.expandString(cdefaultPath)) ?? solutionOutlineTree.expandString(cdefaultPath))
        );

        const want = new Map<string, string>();
        want.set('solution', 'Solution: USB_Device');
        let countContext = 1;
        for (const cbuild of csolution.cbuildYmlRoot.values()) {
            const cbuildItem = cbuild.getChildItem();

            const board = cbuildItem?.getValueAsString('board') ?? '';
            want.set('board', board);

            const device = cbuildItem?.getValueAsString('device') ?? '';
            want.set('device', device);

            if (hasCdefault) {
                want.set('cdefault', 'cdefault');
            }

            const context = cbuildItem?.getValueAsString('context') ?? '';
            want.set('context' + countContext.toString(), context);;
            countContext++;
        }

        // get results from tree
        const addBooks = jest.spyOn(docManager, 'addBooks');
        const createHardwareNodes = jest.spyOn(HardwareItemBuilder.prototype, 'createHardwareNodes');
        const tree = solutionOutlineTree.createTree();
        const builds = [...csolution.cbuildYmlRoot.values()].map(root => root.getChildItem()!);
        expect(builds.length).toBeGreaterThan(1);
        expect(addBooks).not.toHaveBeenCalled();
        expect(createHardwareNodes).toHaveBeenCalledTimes(builds.length);
        addBooks.mockRestore();
        createHardwareNodes.mockRestore();
        const got = new Map<string, string>();

        let count = 1;
        for (const { label } of tree.getChildren().map(item => ({ label: item.getAttribute('label') ?? '' }))) {
            const hardwareName = label.replace(/^Device: |^Board: /, '');
            got.set(`treeItem${count++}`, hardwareName);
        }

        expect(Array.from(want.values())).toEqual(Array.from(got.values()));
    });

    it.each([
        ['Cortex-M0+', 'Cortex-M4'],
        ['Cortex-M4', 'Cortex-M0+'],
    ] as const)('keeps manuals for %s and %s until a core is disabled', async (firstCore, secondCore) => {
        const csolution = new CSolution();
        expect(await csolution.load(path.join(tmpSolutionDir, 'USBD', 'USB_Device.csolution.yml'))).toBe(ETextFileResult.Success);
        const builds = [...csolution.cbuildYmlRoot.entries()];
        expect(builds).toHaveLength(2);
        const deviceName = csolution.getDeviceNameWithVendor();
        for (const [index, [, root]] of builds.entries()) {
            const build = root.getChildItem()!;
            build.getChild('processor')!.setValue('core', index === 0 ? firstCore : secondCore);
            build.setValue('device', `${deviceName}:CPU${index}`);
        }
        const manuals = {
            'Cortex-M0+': [
                'Armv6-M Architecture Reference Manual',
                'CoreSight MTB-M0+ Technical Reference Manual',
                'Cortex-M0+ Technical Reference Manual',
                'Cortex-M0+ Devices Generic User Guide',
            ],
            'Cortex-M4': [
                'ARMv7-M Architecture Reference Manual',
                'Embedded Trace Macrocell Architecture Specification (ETMv1.0 to ETMv3.5)',
                'CoreSight ETM-M4 Technical Reference Manual',
                'Cortex-M4 Technical Reference Manual',
                'Cortex-M4 Devices Generic User Guide',
            ],
        };
        const manager = new DocManager(path.resolve('src/doc-manager/arm-docs.json'));
        try {
            expect(await manager.initialize(path.join(testDataHandler.tmpDir, firstCore, '.docs'))).toBe(ETextFileResult.Success);
            const inventory = manager.file.stringify();
            const outline = new SolutionOutlineTree(csolution, rpcData, manager);
            const tree = outline.createTree();
            const hardware = tree.getChildren().filter(item => item.getTag() === 'board' || item.getTag() === 'device');
            expect(hardware.map(item => item.getTag())).toEqual(['board', 'device']);
            const device = hardware[1];
            expect(device.getAttribute('hardwareName')).toBe(deviceName);
            expect(device.getChildren().filter(item => item.getTag() === 'book').map(item => item.getAttribute('label')))
                .toEqual([...manuals[firstCore], ...manuals[secondCore], 'Arm CoreSight Architecture Specification v3.0'].sort((a, b) => a.localeCompare(b)));

            csolution.cbuildYmlRoot.delete(builds[1][0]);
            const refreshedDevice = outline.createTree().getChild('device')!;
            expect(refreshedDevice.getChildren().filter(item => item.getTag() === 'book').map(item => item.getAttribute('label')))
                .toEqual([...manuals[firstCore], 'Arm CoreSight Architecture Specification v3.0'].sort((a, b) => a.localeCompare(b)));
            expect(manager.file.stringify()).toBe(inventory);
        } finally {
            manager.dispose();
        }
    });

    it('creates error node when csolution is undefined', () => {
        const solutionOutlineTree = new SolutionOutlineTree(undefined, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        const children = tree.getChildren() as COutlineItem[];
        expect(children).toHaveLength(1);

        const errorNode = children[0];
        expect(errorNode.getAttribute('iconPath')).toBe('error');
        expect(errorNode.getAttribute('description')).toBe('Solution could not be loaded');
    });

    it('shows local books directly under the first row before build files exist', async () => {
        const csolution = new CSolution();
        csolution.solutionPath = path.join(testDataHandler.tmpDir, 'DocsExample.csolution.yml');
        await docManager.setActiveSolution(csolution.solutionPath);
        const builder = new SolutionOutlineTree(csolution, rpcData, docManager);
        const empty = builder.createTree().getChildren()[0] as COutlineItem;
        expect(empty.getAttribute('label')).toBe('Solution: DocsExample');
        expect(empty.getFeatures()).toBe('docParent');
        expect(empty.getAttribute('expandable')).toBe('0');

        const source = path.join(testDataHandler.tmpDir, 'Notes.md');
        fsUtils.writeTextFile(source, '# Solution notes');
        const added = await docManager.addDocument({ solution: 'active' }, source);
        const row = builder.createTree().getChildren()[0];
        expect(row.getAttribute('expandable')).toBe('2');
        expect(row.getChildren().map(book => [
            book.getTag(), book.getAttribute('docPath'), book.getAttribute('docParentTag'), book.getAttribute('features'),
        ])).toEqual([['book', added.path, 'solution', 'docFile;userDoc']]);
    });

    it('creates error node when build files exist but none are usable', () => {
        const csolution = new CSolution();
        csolution.cbuildYmlRoot = new Map<string, CTreeItem>([
            ['dummy.cbuild.yml', new CTreeItem('cbuild')],
        ]);

        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        const children = tree.getChildren() as COutlineItem[];
        expect(children).toHaveLength(1);

        const errorNode = children[0];
        expect(errorNode.getAttribute('iconPath')).toBe('error');
        expect(errorNode.getAttribute('description')).toBe('Solution could not be loaded');
    });

    it('creates error node when no projects can be loaded', () => {
        const csolution = new CSolution();

        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        const children = tree.getChildren() as COutlineItem[];
        expect(children).toHaveLength(1);

        const errorNode = children[0];
        expect(errorNode.getAttribute('iconPath')).toBe('error');
        expect(errorNode.getAttribute('description')).toBe('Solution could not be loaded');
    });

    it('test tree content for project items', async () => {
        // load golden data
        const projectPath = path.join(tmpSolutionDir, 'USBD', 'HID', 'HID.cproject.yml');
        const cprojectContent = fsUtils.readTextFile(projectPath);

        // get results from tree
        const fileName = path.join(tmpSolutionDir, 'USBD', 'USB_Device.csolution.yml');
        const csolution = new CSolution();
        const outDirHID = path.join(tmpSolutionDir, 'USBD', 'out', 'HID', 'B-U585I-IOT02A', 'Release');

        let loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);
        rpcData.seedVariables('HID.Release+B-U585I-IOT02A', { 'OutDir()': outDirHID, 'Dname': 'STM32U585AIIx' });

        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        let tree = solutionOutlineTree.createTree();

        const rtxComponent = findNodeByLabel(tree, 'component', 'ARM::CMSIS:RTOS2:Keil RTX5&Source');
        expect(rtxComponent?.getHeader()).toBe('cmsis_os2.h');
        expect(rtxComponent?.getHeaders().map(item => item.getHeader())).toContain('rtx_os.h');

        const usartComponent = findNodeByLabel(tree, 'component', 'Keil::CMSIS Driver:USART');
        expect(usartComponent?.getHeader()).toBe('Driver_USART.h');
        expect(usartComponent?.getHeaders().map(item => item.getHeader())).toContain('USART_STM32.h');

        const massStorageProject = findNodeByLabel(tree, 'project', 'MassStorage.Debug+B-U585I-IOT02A');
        const stderrComponent = findNodeByLabel(massStorageProject!, 'component', 'ARM::CMSIS-Compiler:STDERR:Custom');
        expect(stderrComponent?.getHeaders().map(item => item.getHeader())).toContain('retarget_stderr.h');

        let topItems = tree.getChildren();
        expect(topItems.length).toBe(6); // solution, device, board, cdefault and two projects
        const project = topItems[4];
        const children = project.getChildren();

        const gotGroups: string[] = [];
        const gotComponents: string[] = [];
        for (const child of children) {
            const tag = child.getTag();
            const label = child.getAttribute('label') ?? '';
            if (tag == 'group') {
                gotGroups.push('- group: ' + label);
            }
            if (tag == 'components') {
                const children = child.getChildren();
                for (const child of children) {
                    const label = child.getAttribute('label') ?? '';
                    gotComponents.push('- component: ' + label);
                }
            }
        }
        // groups
        const groups = gotGroups.filter(gotGroup => cprojectContent.includes(gotGroup));
        expect(groups).toContain('- group: Documentation');
        expect(groups).toContain('- group: USB');

        // components
        const components = gotComponents.filter(gotComponent => cprojectContent.includes(gotComponent));
        expect(components).toContain('- component: ARM::CMSIS:OS Tick:SysTick');
        expect(components).toContain('- component: ARM::CMSIS:RTOS2:Keil RTX5&Source');
        expect(components).toContain('- component: Keil::USB&MDK:CORE');
        expect(components).toContain('- component: Keil::USB&MDK:Device');
        expect(components).toContain('- component: Keil::USB&MDK:Device:HID');

        let res = await dumpOutline(tree, 'USBD', 'CmsisViewTreeDmp.txt','CmsisViewTreeRef.txt');
        expect(res.dump).toEqual(res.ref);

        // emulate removing the project from target set by modifying cbuild-idx.yml
        const cbuilds = csolution.cbuildIdxFile.topItem?.getChild('cbuilds');
        const cbuildToRemove = cbuilds?.getChildByValue('project','HID');
        cbuilds?.removeChild(cbuildToRemove);
        csolution.cbuildIdxFile.save();

        loadResult = await csolution.loadBuildFiles();
        tree = solutionOutlineTree.createTree();
        topItems = tree.getChildren();
        expect(topItems.length).toBe(5); // solution, device, board, cdefault, one project
        res = await dumpOutline(tree, 'USBD', 'CmsisViewTreeOneProjDmp.txt','CmsisViewTreeOneProjRef.txt');
        expect(res.dump).toEqual(res.ref);

    });
    it('uses the full context on component-gen nodes when a target set is active', async () => {
        const fileName = path.join(tmpSolutionDir, 'USBD', 'USB_Device.csolution.yml');
        const csolution = new CSolution();

        const loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);

        jest.spyOn(csolution, 'getActiveTargetSetName').mockReturnValue('B-U585I-IOT02A@fvp');

        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        const componentGenNodes = findComponentGenNodes(tree as COutlineItem);
        expect(componentGenNodes.length).toBeGreaterThan(0);
        for (const node of componentGenNodes) {
            expect(node.getAttribute('context')).toMatch(/^[^.]+\.[^+]+\+B-U585I-IOT02A$/);
            expect(node.getAttribute('activeTarget')).toBeUndefined();
        }
    });

    it('uses the full context on component-gen nodes when no target set is active', async () => {
        const fileName = path.join(tmpSolutionDir, 'USBD', 'USB_Device.csolution.yml');
        const csolution = new CSolution();

        const loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);

        jest.spyOn(csolution, 'getActiveTargetSetName').mockReturnValue(undefined);

        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        const componentGenNodes = findComponentGenNodes(tree as COutlineItem);
        expect(componentGenNodes.length).toBeGreaterThan(0);
        for (const node of componentGenNodes) {
            expect(node.getAttribute('context')).toMatch(/^[^.]+\.[^+]+\+B-U585I-IOT02A$/);
            expect(node.getAttribute('activeTarget')).toBeUndefined();
        }
    });

    it('test tree content for West project', async () => {
        const fileName = path.join(tmpSolutionDir, 'WestSupport', 'solution.csolution.yml');
        const csolution = new CSolution();

        const loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);
        expect(csolution.hasWestProject()).toBeTruthy();

        for (const cbuildYml of csolution.cbuildYmlRoot.values()) {
            const cbuild = cbuildYml.getChildItem();
            if (cbuild) {
                await docManager.addBooks(cbuild);
            }
        }

        // get results from tree
        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        const res = await dumpOutline(tree, 'WestSupport', 'CmsisViewTreeDmp.txt','CmsisViewTreeRef.txt');
        expect(res.dump).toEqual(res.ref);
    });

    it('should identify West projects by filename pattern', async () => {
        const fileName = path.join(tmpSolutionDir, 'WestSupport', 'solution.csolution.yml');
        const csolution = new CSolution();

        const loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);

        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        // Find West project nodes
        const projectNodes = (tree.getChildren() as COutlineItem[]).filter(
            (node) => node.getAttribute('description') === '(West)'
        );

        expect(projectNodes.length).toBeGreaterThan(0);

        // Check that West projects have filenames ending with .cproject-west.yml
        for (const projectNode of projectNodes) {
            const resourcePath = projectNode.getAttribute('resourcePath');
            expect(resourcePath).toMatch(/\.cproject-west\.yml$/);
        }
    });

    it('should set prjConfPath attribute for West project when prj.conf exists', async () => {
        const fileName = path.join(tmpSolutionDir, 'WestSupport', 'solution.csolution.yml');
        const csolution = new CSolution();

        const loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);

        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        // Find West project nodes
        const westProjects = (tree.getChildren() as COutlineItem[]).filter(
            (node) => node.getAttribute('description') === '(West)'
        );

        expect(westProjects.length).toBeGreaterThan(0);

        // Each West project should potentially have prjConfPath if prj.conf exists
        for (const projectNode of westProjects) {
            const prjConfPath = projectNode.getAttribute('prjConfPath');

            // If prjConfPath is set, it should end with 'prj.conf'
            if (prjConfPath) {
                expect(prjConfPath).toMatch(/prj\.conf$/);
            }
        }
    });

    it('should not set prjConfPath for non-West projects', async () => {
        const fileName = path.join(tmpSolutionDir, 'USBD', 'USB_Device.csolution.yml');
        const csolution = new CSolution();

        const loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);

        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        // Find all project nodes
        const projectNodes = (tree.getChildren() as COutlineItem[]).filter(
            (node) => node.getTag() === 'project'
        );

        expect(projectNodes.length).toBeGreaterThan(0);

        // Non-West projects should not have prjConfPath
        for (const projectNode of projectNodes) {
            const prjConfPath = projectNode.getAttribute('prjConfPath');
            expect(prjConfPath).toBeUndefined();
        }
    });

    it('creates a CMake project node with its source file and generated groups', async () => {
        const fileName = path.join(tmpSolutionDir, 'CMakeSupport', 'solution.csolution.yml');
        const csolution = new CSolution();

        const loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);

        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();
        const cmakeProject = (tree.getChildren() as COutlineItem[]).find(
            node => node.getAttribute('description') === '(CMake)'
        );

        expect(cmakeProject).toBeDefined();
        expect(cmakeProject?.getAttribute('resourcePath')).toBe(
            path.join(tmpSolutionDir, 'CMakeSupport', 'app.v2', 'firmware.cproject-cmake.yml')
        );
        expect(cmakeProject?.getAttribute('prjCmakePath')).toBe(
            path.join(tmpSolutionDir, 'CMakeSupport', 'app.v2', 'CMakeLists.txt')
        );
        expect(cmakeProject?.getAttribute('prjConfPath')).toBeUndefined();
        expect(findNodeByLabel(cmakeProject!, 'group', 'Application')).toBeDefined();
        expect(findNodeByLabel(cmakeProject!, 'group', 'Generated Sources')).toBeDefined();
    });

    it('shows both same-title manuals from different cores even when only one has a local copy', async () => {
        const csolution = new CSolution();
        expect(await csolution.load(path.join(tmpSolutionDir, 'WestSupport', 'solution.csolution.yml'))).toBe(ETextFileResult.Success);
        const [first, second] = [...csolution.cbuildYmlRoot.values()].map(build => build.getChildItem()!);
        first.createChild('processor', true).setValue('core', 'Cortex-M4');
        second.createChild('processor', true).setValue('core', 'Cortex-M7');
        expect(await docManager.initialize(path.join(testDataHandler.tmpDir, '.multicore-docs'))).toBe(ETextFileResult.Success);
        const firstBook = docManager.file.getDocs('arm-docs', 'common').find(book => book.id === 'ddi0439')!;
        const secondBook = docManager.file.getDocs('arm-docs', 'common').find(book => book.id === 'ddi0489')!;
        secondBook.title = firstBook.title;
        secondBook.path = path.join(testDataHandler.tmpDir, 'core-manual.pdf');
        fsUtils.writeTextFile(secondBook.path, '%PDF-1.7');

        const tree = new SolutionOutlineTree(csolution, rpcData, docManager).createTree();
        const device = findNodeByLabel(tree, 'device', `Device: ${csolution.getDeviceNameWithVendor()}`);
        const matches = device?.getChildren().filter(item => item.getAttribute('label') === firstBook.title);
        expect(matches?.map(item => item.getAttribute('docName'))).toEqual([firstBook.name, secondBook.name]);
    });

    it('test tree content for Image Only multicore solution', async () => {
        const fileName = path.join(tmpSolutionDir, 'ImageOnly', 'image-only-multicore.csolution.yml');
        const csolution = new CSolution();

        const loadResult = await csolution.load(fileName);
        expect(loadResult).toEqual(ETextFileResult.Success);

        for (const cbuildYml of csolution.cbuildYmlRoot.values()) {
            const cbuild = cbuildYml.getChildItem();
            if (cbuild) {
                await docManager.addBooks(cbuild);
            }
        }

        // get results from tree
        const solutionOutlineTree = new SolutionOutlineTree(csolution, rpcData, docManager);
        const tree = solutionOutlineTree.createTree();

        const res = await dumpOutline(tree, 'ImageOnly', 'CmsisViewTreeMulticoreDmp.txt','CmsisViewTreeMulticoreRef.txt');
        expect(res.dump).toEqual(res.ref);
    });

});
