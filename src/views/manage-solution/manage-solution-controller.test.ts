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

import { findUIOptionByYmlNode } from '../../debug/debug-adapters-yaml-file.factory';
import { DebugAdaptersYamlFile, UISection } from '../../debug/debug-adapters-yaml-file';
import { ManageSolutionController } from './manage-solution-controller';
import { ProjectSelection } from './view/state/manage-solution-state';
import { TestDataHandler, TmpDirReplacer } from '../../__test__/test-data';
import path from 'path';
import { ETextFileResult, TextFile } from '@open-cmsis-pack/cmsis-common/text-file';
import { stripTwoExtensions } from '@open-cmsis-pack/cmsis-common/string-utils';
import { solutionManagerFactory } from '../../solutions/solution-manager.factories';
import { csolutionFactory } from '../../solutions/csolution.factory';
import { CmsisSettingsJsonFile } from '../../global/cmsis-settings-json-file';
import { ProjectFileUpdaterImpl } from '../../solutions/edit/project-file-updater';
import * as fsUtils from '../../utils/fs-utils';
import * as vscodeUtils from '../../utils/vscode-utils';
import { csolutionServiceFactory } from '../../json-rpc/csolution-rpc-client.factory';
import { ETreeItemKind } from '@open-cmsis-pack/cmsis-common/tree-item';
import YAML from 'yaml';
import * as vscode from 'vscode';

/**
 * Build generated (current) and reference JSON strings for a context selection state.
 * Only input: absolute path to a *.csolution.yml file.
 * Returns: { generated, reference } JSON strings (paths sanitized to TEST_PATH).
 */
async function getSolutionDataStrings(solutionDir: string, solutionName: string): Promise<{ generated: string; reference: string; }> {
    const solutionPath = path.join(solutionDir, solutionName);
    const solutionManager = solutionManagerFactory({
        getCsolution: jest.fn().mockReturnValue(csolutionFactory({ solutionPath })),
    });

    const controller = new ManageSolutionController();
    const res = await controller.loadSolution(solutionPath);
    if (res === ETextFileResult.Error || res === ETextFileResult.NotExists) {
        throw new Error(`Failed to load solution: ${solutionPath}`);
    }

    // eslint-disable-next-line @typescript-eslint/no-unused-vars, unused-imports/no-unused-vars
    const { availableCoreNames, usedCoreNames, ...selectionState } = controller.solutionData;
    const generated = JSON.stringify(selectionState, TmpDirReplacer(solutionDir), 4);

    const genFile = new TextFile(stripTwoExtensions(solutionPath) + 'Gen.json');
    genFile.text = generated;
    genFile.save(); // in case we need to update reference

    const refFile = new TextFile(stripTwoExtensions(solutionPath) + 'Ref.json');
    refFile.load();
    const reference = refFile.text;

    await controller.saveSolution(solutionManager);

    // save modified YAML for further testing
    controller.csolutionYml.save(stripTwoExtensions(solutionPath) + 'Gen.csolution.yml');

    return { generated, reference };
}

describe('manage-solution-controller', () => {

    const testDataHandler = new TestDataHandler();
    let tmpSolutionDir: string;
    let cmsisJsonFilePath: string;
    let autoRefreshOnFileChange: boolean | undefined;

    const activeSimpleSolutionManager = () => solutionManagerFactory({
        getCsolution: jest.fn().mockReturnValue(csolutionFactory({ solutionPath: path.join(tmpSolutionDir, 'simple/test.csolution.yml') })),
    });

    beforeAll(async () => {
        tmpSolutionDir = testDataHandler.copyTestDataToTmp('solutions');
        cmsisJsonFilePath = path.join(testDataHandler.tmpDir, '.vscode', 'cmsis.json');
        jest.spyOn(vscodeUtils, 'getWorkspaceFolder').mockReturnValue(testDataHandler.tmpDir);
    });

    beforeEach(() => {
        autoRefreshOnFileChange = undefined;
        jest.mocked(vscode.workspace.getConfiguration).mockReturnValue({
            get: jest.fn((_key: string, defaultValue: unknown) => autoRefreshOnFileChange ?? defaultValue),
        } as unknown as vscode.WorkspaceConfiguration);
    });

    afterEach(() => {
        testDataHandler.rmFile(cmsisJsonFilePath);
    });

    afterAll(() => {
        testDataHandler.dispose();
        jest.restoreAllMocks();
    });

    it('creates a default target set ', async () => {
        const { generated, reference } = await getSolutionDataStrings(tmpSolutionDir, 'simple/test.csolution.yml');
        expect(generated).toEqual(reference);
    });

    it('creates a default target set for solution without build types', async () => {
        const { generated, reference } = await getSolutionDataStrings(tmpSolutionDir, 'simple/testNoBuildType.csolution.yml');
        expect(generated).toEqual(reference);
    });

    it('creates no project contexts if target set already exists', async () => {
        const { generated, reference } = await getSolutionDataStrings(tmpSolutionDir, 'simple/testEmptyTargetType.csolution.yml');
        expect(generated).toEqual(reference);
    });

    it('creates solution data from the given solution model and selected contexts', async () => {
        const { generated, reference } = await getSolutionDataStrings(tmpSolutionDir, 'targetSet/TargetSets.csolution.yml');
        expect(generated).toEqual(reference);
    });

    it('creates solution data for West solution', async () => {
        const { generated, reference } = await getSolutionDataStrings(tmpSolutionDir, 'WestSupport/solution.csolution.yml');
        expect(JSON.parse(generated)).toEqual(JSON.parse(reference));
    });

    it('creates solution data for a CMake project', async () => {
        const { generated, reference } = await getSolutionDataStrings(tmpSolutionDir, 'CMakeSupport/solution.csolution.yml');
        expect(JSON.parse(generated)).toEqual(JSON.parse(reference));
    });

    it('creates cmsis.json when the target selections are unchanged defaults', async () => {
        const controller = new ManageSolutionController();
        const solutionPath = path.join(tmpSolutionDir, 'simple/test.csolution.yml');
        const solutionManager = activeSimpleSolutionManager();
        await controller.loadSolution(solutionPath);

        expect(fsUtils.fileExists(cmsisJsonFilePath)).toBe(false);

        await controller.saveSolution(solutionManager);

        expect(fsUtils.fileExists(cmsisJsonFilePath)).toBe(true);
        expect(controller.cmsisJsonFile.getSettings()).toEqual(expect.objectContaining({
            activeSolution: path.relative(
                path.dirname(controller.cmsisJsonFile.fileName),
                solutionPath
            ).replaceAll('\\', '/'),
            activeTarget: 'TEST_TARGET',
        }));
        expect(solutionManager.refresh).not.toHaveBeenCalled();
    });

    it('leaves modified solution conversion to the watcher in automatic mode', async () => {
        const controller = new ManageSolutionController();
        const solutionManager = activeSimpleSolutionManager();
        await controller.loadSolution(path.join(tmpSolutionDir, 'simple/test.csolution.yml'));
        controller.csolutionYml.text = controller.csolutionYml.text + '\n';

        expect(await controller.saveSolution(solutionManager)).toBe(true);
        expect(solutionManager.refresh).not.toHaveBeenCalled();

        await controller.saveSolution(solutionManager);
        expect(solutionManager.refresh).not.toHaveBeenCalled();
    });

    it('saves a previous solution without overwriting the current solution or its settings', async () => {
        const oldPath = path.join(tmpSolutionDir, 'simple/test.csolution.yml');
        const newPath = path.join(tmpSolutionDir, 'simple/testNoBuildType.csolution.yml');
        const controller = new ManageSolutionController();
        await controller.loadSolution(oldPath);
        controller.activeTargetSetWrap.addImage('unsaved.axf');
        controller.cmsisJsonFile.activeTargetTypeName = 'OLD_TARGET';

        const currentSettings = new CmsisSettingsJsonFile(cmsisJsonFilePath);
        currentSettings.solutionPath = newPath;
        currentSettings.setActiveSelection('NEW_TARGET');
        expect(await currentSettings.save()).not.toBe(ETextFileResult.Error);

        const currentSolution = csolutionFactory({ solutionPath: newPath });
        const copySolution = jest.spyOn(currentSolution.csolutionYml, 'copyFrom');
        const copySettings = jest.spyOn(currentSolution.cmsisJsonFile, 'copyFrom');
        const solutionManager = solutionManagerFactory({ getCsolution: jest.fn().mockReturnValue(currentSolution) });
        autoRefreshOnFileChange = false;

        expect(await controller.saveSolution(solutionManager)).toBe(true);
        const savedSettings = new CmsisSettingsJsonFile(cmsisJsonFilePath);
        savedSettings.solutionPath = oldPath;
        expect(await savedSettings.load()).toBe(ETextFileResult.Success);
        expect(savedSettings.activeTargetTypeName).toBe('OLD_TARGET');
        expect(savedSettings.get('activeTarget')).toBe('NEW_TARGET');
        expect(savedSettings.get('activeSolution')).toBe(path.relative(path.dirname(cmsisJsonFilePath), newPath).replaceAll('\\', '/'));
        const savedSolution = new TextFile(oldPath);
        expect(await savedSolution.load()).toBe(ETextFileResult.Success);
        expect(savedSolution.text).toContain('unsaved.axf');
        expect(copySolution).not.toHaveBeenCalled();
        expect(copySettings).not.toHaveBeenCalled();
        expect(solutionManager.refresh).not.toHaveBeenCalled();
    });

    it('preserves both pack and target edits when VS Code saves both editors together', async () => {
        const data = new TestDataHandler();
        try {
            const directory = data.copyTestDataToTmp('solutions/simple');
            const solutionPath = path.join(directory, 'test.csolution.yml');
            const projectPath = path.join(directory, 'project.cproject.yml');
            const solutionManager = solutionManagerFactory({
                getCsolution: jest.fn().mockReturnValue(csolutionFactory({ solutionPath })),
            });
            const controller = new ManageSolutionController();
            await controller.loadSolution(solutionPath);
            controller.activeTargetSetWrap.addImage('target-image.axf');
            const updater = new ProjectFileUpdaterImpl(solutionManager);

            expect(await Promise.all([
                updater.updateUsedItems('project.Debug+TEST_TARGET', projectPath, {
                    success: true, components: [], packs: [{ pack: 'ARM::CMSIS', origin: solutionPath, selected: true }],
                }),
                controller.saveSolution(solutionManager),
            ])).toEqual([true, true]);

            const savedSolution = new TextFile(solutionPath);
            expect(await savedSolution.load()).toBe(ETextFileResult.Success);
            expect(savedSolution.text).toContain('pack: ARM::CMSIS');
            expect(savedSolution.text).toContain('target-image.axf');
        } finally {
            data.dispose();
        }
    });

    it('refreshes after a modified solution save in dirty-only mode', async () => {
        autoRefreshOnFileChange = false;
        const controller = new ManageSolutionController();
        const solutionManager = activeSimpleSolutionManager();
        await controller.loadSolution(path.join(tmpSolutionDir, 'simple/test.csolution.yml'));
        controller.csolutionYml.text += '\n';

        expect(await controller.saveSolution(solutionManager)).toBe(true);
        expect(solutionManager.refresh).toHaveBeenCalledTimes(1);

        await controller.saveSolution(solutionManager);
        expect(solutionManager.refresh).toHaveBeenCalledTimes(1);
    });

    it('refreshes when only cmsis.json changes in automatic mode', async () => {
        const controller = new ManageSolutionController();
        const solutionManager = activeSimpleSolutionManager();
        await controller.loadSolution(path.join(tmpSolutionDir, 'simple/test.csolution.yml'));
        jest.spyOn(controller.csolutionYml, 'save').mockResolvedValue(ETextFileResult.Unchanged);
        controller.cmsisJsonFile.activeTargetTypeName = 'TEST_TARGET';

        expect(await controller.saveSolution(solutionManager)).toBe(true);
        expect(solutionManager.refresh).toHaveBeenCalledTimes(1);
        expect(fsUtils.fileExists(cmsisJsonFilePath)).toBe(true);
    });

    it('refreshes when only cmsis.json changes in dirty-only mode', async () => {
        autoRefreshOnFileChange = false;
        const controller = new ManageSolutionController();
        const solutionManager = activeSimpleSolutionManager();
        await controller.loadSolution(path.join(tmpSolutionDir, 'simple/test.csolution.yml'));
        jest.spyOn(controller.csolutionYml, 'save').mockResolvedValue(ETextFileResult.Unchanged);
        controller.cmsisJsonFile.activeTargetTypeName = 'TEST_TARGET';

        expect(await controller.saveSolution(solutionManager)).toBe(true);
        expect(solutionManager.refresh).toHaveBeenCalledTimes(1);
    });

    it('leaves mixed solution and cmsis.json saves to the watcher in automatic mode', async () => {
        const controller = new ManageSolutionController();
        const solutionManager = activeSimpleSolutionManager();
        await controller.loadSolution(path.join(tmpSolutionDir, 'simple/test.csolution.yml'));
        controller.csolutionYml.text += '\n';
        controller.cmsisJsonFile.activeTargetTypeName = 'TEST_TARGET';

        expect(await controller.saveSolution(solutionManager)).toBe(true);
        expect(solutionManager.refresh).not.toHaveBeenCalled();
    });

    it('does not write an empty active target', async () => {
        const controller = new ManageSolutionController();
        const solutionPath = path.join(tmpSolutionDir, 'simple/test.csolution.yml');
        const solutionManager = activeSimpleSolutionManager();
        await controller.loadSolution(solutionPath);
        jest.spyOn(controller, 'activeTargetTypeName', 'get').mockReturnValue(undefined);

        await controller.saveSolution(solutionManager);

        expect(controller.cmsisJsonFile.get('activeTarget')).toBeUndefined();
    });

    it('does not overwrite cmsis.json after it fails to load', async () => {
        const invalidSettings = '{ invalid json';
        fsUtils.writeTextFile(cmsisJsonFilePath, invalidSettings);
        const controller = new ManageSolutionController();
        const solutionPath = path.join(tmpSolutionDir, 'simple/test.csolution.yml');

        await controller.loadSolution(solutionPath);
        await controller.saveSolution(activeSimpleSolutionManager());

        expect(fsUtils.readTextFile(cmsisJsonFilePath)).toBe(invalidSettings);
    });

    it('does not update the cmsis.json stamp when saving fails', async () => {
        fsUtils.writeTextFile(cmsisJsonFilePath, '{}');
        const controller = new ManageSolutionController();
        const solutionPath = path.join(tmpSolutionDir, 'simple/test.csolution.yml');
        await controller.loadSolution(solutionPath);
        fsUtils.writeTextFile(cmsisJsonFilePath, '{ "external": true }');
        jest.spyOn(controller.cmsisJsonFile, 'save').mockResolvedValue(ETextFileResult.Error);

        const solutionManager = activeSimpleSolutionManager();
        expect(await controller.saveSolution(solutionManager)).toBe(false);

        expect(controller.hasExternalFileChanges()).toBe(true);
        expect(solutionManager.refresh).not.toHaveBeenCalled();
    });

    it('preserves CMake settings when selected contexts are reapplied', async () => {
        const controller = new ManageSolutionController();
        const solutionPath = path.join(tmpSolutionDir, 'CMakeSupport', 'solution.csolution.yml');
        expect(await controller.loadSolution(solutionPath)).toBe(ETextFileResult.Success);

        const solutionData = controller.solutionData;
        expect(solutionData.projects).toEqual([expect.objectContaining({
            name: 'firmware',
            selected: true,
            selectedBuildType: 'Debug',
            device: 'CM0',
            projectType: 'CMake',
            readOnly: true,
        })]);

        controller.solutionData = solutionData;

        const roundTripPath = path.join(tmpSolutionDir, 'CMakeSupport', 'round-trip.csolution.yml');
        expect(await controller.csolutionYml.save(roundTripPath)).toBe(ETextFileResult.Success);

        const reloadedController = new ManageSolutionController();
        expect(await reloadedController.loadSolution(roundTripPath)).toBe(ETextFileResult.Success);
        const output = YAML.parse(reloadedController.csolutionYml.stringify());
        expect(output.solution.projects[0].cmake).toEqual({
            source: './app.v2',
            'project-id': 'firmware',
            device: ':CM0',
            generator: 'Ninja',
            configure: ['-DCMAKE_BUILD_TYPE=Debug'],
            target: 'firmware',
            images: [{
                image: 'build/core0.axf',
                type: 'elf',
            }],
        });
        expect(output.solution['target-types'][0]['target-set'][0].images).toEqual([
            { 'project-context': 'firmware.Debug' },
        ]);
        expect(reloadedController.solutionData.projects[0]).toEqual(expect.objectContaining({
            name: 'firmware',
            selected: true,
            selectedBuildType: 'Debug',
            projectType: 'CMake',
            readOnly: true,
        }));
    });

    it('Returns customized debug adapters', async () => {
        const controller = new ManageSolutionController();

        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const customPathToUv4 = 'c:/Custom/Path/To/uv4.exe';
        controller.customDebugAdapterDefaults = {
            'Keil uVision': {
                'uv4': customPathToUv4
            }
        };

        expect(await controller.debugAdapters).toBeDefined();

        await controller['refreshDebugAdapters']();

        const uvAdapter = (await controller.debugAdapters)?.find(adapter => adapter.name === 'Keil uVision');
        expect(uvAdapter).toBeDefined();

        const option = findUIOptionByYmlNode(uvAdapter?.['user-interface'] ?? [], 'uv4');
        expect(option?.default).toBe(customPathToUv4);
    });

    describe('dynamic trace settings', () => {
        /** Loads a real solution and its static adapter definitions for trace editing. */
        async function createTraceController(experimentalFeatures = true): Promise<ManageSolutionController> {
            const controller = new ManageSolutionController();
            controller.experimentalFeatures = experimentalFeatures;
            controller.csolutionService = csolutionServiceFactory();
            expect(await controller.loadSolution(path.join(tmpSolutionDir, 'simple/test.csolution.yml'))).toBe(ETextFileResult.Success);
            controller.enableDebugger(true, 'CMSIS-DAP@pyOCD');
            return controller;
        }

        /** Reads the trace descriptor after rebuilding the backend adapter list. */
        async function getTraceSection(controller: ManageSolutionController): Promise<UISection | undefined> {
            const adapters = await controller.refreshDebugAdapters();
            return adapters.find(adapter => adapter.name === 'CMSIS-DAP@pyOCD')?.['user-interface']
                ?.find(section => section['yml-node'] === 'trace');
        }

        it('hides trace when experimental features are disabled while retaining the static adapter settings', async () => {
            const controller = await createTraceController(false);

            expect(await getTraceSection(controller)).toBeUndefined();
            const adapters = await controller.debugAdapters;
            expect(adapters.every(adapter => adapter['user-interface']?.every(section => section['yml-node'] !== 'trace'))).toBe(true);
            expect(adapters.find(adapter => adapter.name === 'CMSIS-DAP@pyOCD')?.['user-interface']
                ?.find(section => section.section === 'Debug Interface')?.options.map(option => option.name))
                .toEqual(['Clock (kHz)', 'Protocol']);
            expect(controller.activeDebugger?.item?.getChild('trace')).toBeUndefined();
        });

        it('hides and restores trace settings when experimental features change without altering configuration', async () => {
            const controller = await createTraceController();
            controller.addDebugAdapterSubsection('trace', ['serialwire']);
            controller.setDebuggerParameter('trace', 'input-clock', 48000000, ['serialwire']);
            const configured = controller.activeDebugger?.object;
            const traceSection = await getTraceSection(controller);

            controller.experimentalFeatures = false;
            expect(await getTraceSection(controller)).toBeUndefined();
            expect(controller.activeDebugger?.object).toEqual(configured);

            controller.experimentalFeatures = true;
            expect(await getTraceSection(controller)).toEqual(traceSection);
            expect(controller.activeDebugger?.object).toEqual(configured);
        });

        it('extends static adapter settings without creating configuration or duplicating sections', async () => {
            const controller = await createTraceController();
            const before = controller.activeDebugger?.object;

            expect(await getTraceSection(controller)).toEqual({
                section: 'Trace (0)', 'yml-node': 'trace', options: [], subsections: [],
                addOptions: [{ id: 'serialwire', name: 'Serial Wire' }, { id: 'tracebuffer', name: 'Trace Buffer' }],
            });
            await getTraceSection(controller);

            const sections = (await controller.debugAdapters).find(adapter => adapter.name === 'CMSIS-DAP@pyOCD')?.['user-interface'];
            expect(sections?.filter(section => section['yml-node'] === 'trace')).toHaveLength(1);
            expect(sections?.find(section => section.section === 'Debug Interface')?.options.map(option => option.name))
                .toEqual(['Clock (kHz)', 'Protocol']);
            expect(controller.activeDebugger?.object).toEqual(before);
        });

        it('offers and creates Serial Wire only with SWD while keeping Trace Buffer available with JTAG', async () => {
            const controller = await createTraceController();
            controller.setDebuggerParameter(undefined, 'protocol', 'jtag');
            expect((await getTraceSection(controller))?.addOptions).toEqual([
                { id: 'tracebuffer', name: 'Trace Buffer' },
            ]);
            controller.addDebugAdapterSubsection('trace', ['serialwire']);
            expect(controller.activeDebugger?.item?.getChild('trace')).toBeUndefined();
            controller.addDebugAdapterSubsection('trace', ['tracebuffer']);
            expect(controller.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual([{ 'trace-buffer': null, mode: 'file' }]);

            controller.setDebuggerParameter(undefined, 'protocol', 'swd');
            expect((await getTraceSection(controller))?.addOptions).toEqual([
                { id: 'serialwire', name: 'Serial Wire' },
            ]);
            controller.addDebugAdapterSubsection('trace', ['serialwire']);
            expect(controller.activeDebugger?.getTraceSource('swo-uart')?.enabled).toBe(true);
        });

        it('allows switching existing SWO with JTAG and keeps its warning until SWD is selected', async () => {
            const controller = await createTraceController();
            controller.addDebugAdapterSubsection('trace', ['serialwire']);
            controller.setDebuggerParameter('trace', 'input-clock', 48000000, ['serialwire']);
            const configured = controller.activeDebugger?.item?.getChild('trace')?.toObject();
            expect((await getTraceSection(controller))?.subsections?.[0].warning).toBeUndefined();

            controller.setDebuggerParameter(undefined, 'protocol', 'jtag');
            expect((await getTraceSection(controller))?.subsections).toEqual([
                expect.objectContaining({ id: 'serialwire', select: true, removable: true, warning: 'SWO requires SWD protocol' }),
            ]);
            expect(controller.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual(configured);
            controller.setDebugAdapterSubsectionEnabled('trace', ['serialwire'], false);
            expect((await getTraceSection(controller))?.subsections?.[0]).toEqual(expect.objectContaining({
                select: false, warning: 'SWO requires SWD protocol',
            }));
            controller.setDebugAdapterSubsectionEnabled('trace', ['serialwire'], true);
            expect((await getTraceSection(controller))?.subsections?.[0]).toEqual(expect.objectContaining({
                select: true, warning: 'SWO requires SWD protocol',
            }));
            expect(controller.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual(configured);

            controller.setDebuggerParameter(undefined, 'protocol', 'swd');
            expect((await getTraceSection(controller))?.subsections?.[0].warning).toBeUndefined();
            expect(controller.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual(configured);
            controller.setDebuggerParameter(undefined, 'protocol', 'jtag');
            controller.removeDebugAdapterSubsection('trace', ['serialwire']);
            expect(controller.activeDebugger?.item?.getChild('trace')).toBeUndefined();
        });

        it('ignores collective Trace toggles and leaves sources under individual control', async () => {
            const controller = await createTraceController();
            controller.addDebugAdapterSubsection('trace', ['serialwire']);
            controller.addDebugAdapterSubsection('trace', ['tracebuffer']);
            controller.setDebugAdapterSubsectionEnabled('trace', ['serialwire'], false);
            const configured = controller.activeDebugger?.item?.getChild('trace')?.toObject();

            await controller.toggleDebugAdapterSection('trace');
            expect(controller.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual(configured);
            const section = await getTraceSection(controller);
            expect(section?.select).toBeUndefined();
            expect(section?.subsections?.map(source => source.select)).toEqual([false, true]);
        });

        it('adds each supported source once and makes removed sources available again', async () => {
            const controller = await createTraceController();
            controller.addDebugAdapterSubsection('trace', ['serialwire']);
            controller.setDebuggerParameter('trace', 'input-clock', 48000000, ['serialwire']);
            controller.addDebugAdapterSubsection('trace', ['serialwire']);
            controller.addDebugAdapterSubsection('trace', ['tracebuffer']);
            controller.addDebugAdapterSubsection('trace', ['unknown']);

            expect(await getTraceSection(controller)).toEqual(expect.objectContaining({
                section: 'Trace (2)',
                addOptions: [],
                subsections: [
                    expect.objectContaining({
                        id: 'serialwire', select: true,
                        options: [expect.objectContaining({ name: 'Input Clock (kHz)', scale: 1000, range: [0, Number.MAX_SAFE_INTEGER / 1000] })],
                    }),
                    { id: 'tracebuffer', 'yml-node': 'trace-buffer', section: 'Trace Buffer', select: true, removable: true, options: [] },
                ],
            }));
            expect(controller.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual([
                { 'swo-uart': null, mode: 'file', 'input-clock': 48000000 },
                { 'trace-buffer': null, mode: 'file' },
            ]);

            controller.removeDebugAdapterSubsection('trace', ['serialwire']);
            expect(await getTraceSection(controller)).toEqual(expect.objectContaining({
                section: 'Trace (1)',
                addOptions: [{ id: 'serialwire', name: 'Serial Wire' }],
                subsections: [{ id: 'tracebuffer', 'yml-node': 'trace-buffer', section: 'Trace Buffer', select: true, removable: true, options: [] }],
            }));
            controller.removeDebugAdapterSubsection('trace', ['tracebuffer']);
            expect(controller.activeDebugger?.item?.getChild('trace')).toBeUndefined();
        });

        it('preserves sources and clocks when switching sources independently, including after saving', async () => {
            const controller = await createTraceController();
            controller.addDebugAdapterSubsection('trace', ['serialwire']);
            controller.addDebugAdapterSubsection('trace', ['tracebuffer']);
            controller.setDebuggerParameter('trace', 'input-clock', 120000000, ['serialwire']);
            controller.setDebugAdapterSubsectionEnabled('trace', ['serialwire'], false);
            controller.setDebugAdapterSubsectionEnabled('trace', ['tracebuffer'], false);
            expect(controller.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual([
                { 'swo-uart': null, mode: 'off', 'input-clock': 120000000 },
                { 'trace-buffer': null, mode: 'off' },
            ]);

            const disabled = await getTraceSection(controller);
            expect(disabled?.select).toBeUndefined();
            expect(disabled?.subsections?.map(source => source.select)).toEqual([false, false]);

            const savedPath = path.join(tmpSolutionDir, 'simple/trace.csolution.yml');
            expect(await controller.csolutionYml.save(savedPath)).toBe(ETextFileResult.Success);
            const reloaded = new ManageSolutionController();
            reloaded.experimentalFeatures = true;
            reloaded.csolutionService = csolutionServiceFactory();
            expect(await reloaded.loadSolution(savedPath)).toBe(ETextFileResult.Success);
            expect(await getTraceSection(reloaded)).toEqual(disabled);
            expect(reloaded.activeDebugger?.getTraceSource('swo-uart')?.inputClock).toBe(120000000);

            reloaded.setDebugAdapterSubsectionEnabled('trace', ['serialwire'], true);
            expect((await getTraceSection(reloaded))?.subsections?.map(source => source.select)).toEqual([true, false]);
            expect(reloaded.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual([
                { 'swo-uart': null, mode: 'file', 'input-clock': 120000000 },
                { 'trace-buffer': null, mode: 'off' },
            ]);
            reloaded.setDebugAdapterSubsectionEnabled('trace', ['tracebuffer'], true);
            reloaded.setDebugAdapterSubsectionEnabled('trace', ['serialwire'], false);
            expect((await getTraceSection(reloaded))?.subsections?.map(source => source.select)).toEqual([false, true]);
            expect((await getTraceSection(reloaded))?.select).toBeUndefined();
            reloaded.setDebugAdapterSubsectionEnabled('trace', ['serialwire'], true);
            expect((await getTraceSection(reloaded))?.subsections?.map(source => source.select)).toEqual([true, true]);
        });

        it('does not create a trace node when toggling without configured sources', async () => {
            const controller = await createTraceController();
            await controller.toggleDebugAdapterSection('trace');
            expect((await getTraceSection(controller))?.select).toBeUndefined();
            expect(controller.activeDebugger?.item?.getChild('trace')).toBeUndefined();
        });

        it('edits existing YAML sequence entries while preserving sibling options, other entries, and comments', async () => {
            const solutionFile = new TextFile(path.join(tmpSolutionDir, 'simple/existing-trace.csolution.yml'));
            solutionFile.text = `solution:
  target-types:
    - type: Test
      target-set:
        - set:
          debugger:
            name: CMSIS-DAP@pyOCD
            trace:
              - trace-buffer:
                server-port: 5556
              - input-clock: 120000000 # Preserve this clock comment
                swo-uart:
                mode: file
                output-clock: 2000000
                file: ./trace.raw
              - other-transport:
                custom-option: preserved
`;
            expect(await solutionFile.save()).toBe(ETextFileResult.Success);
            const controller = new ManageSolutionController();
            controller.experimentalFeatures = true;
            controller.csolutionService = csolutionServiceFactory();
            expect(await controller.loadSolution(solutionFile.fileName)).toBe(ETextFileResult.Success);
            expect((await getTraceSection(controller))?.subsections?.map(source => source.select)).toEqual([true, false]);

            controller.setDebuggerParameter('trace', 'input-clock', 64000000, ['serialwire']);
            expect(await controller.csolutionYml.save()).toBe(ETextFileResult.Success);
            expect(await solutionFile.load()).toBe(ETextFileResult.Success);
            expect(solutionFile.text).toContain('# Preserve this clock comment');

            const reloaded = new ManageSolutionController();
            reloaded.experimentalFeatures = true;
            reloaded.csolutionService = csolutionServiceFactory();
            expect(await reloaded.loadSolution(solutionFile.fileName)).toBe(ETextFileResult.Success);
            expect(reloaded.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual([
                { 'trace-buffer': null, 'server-port': 5556 },
                { 'swo-uart': null, mode: 'file', 'input-clock': 64000000, 'output-clock': 2000000, file: './trace.raw' },
                { 'other-transport': null, 'custom-option': 'preserved' },
            ]);
            reloaded.removeDebugAdapterSubsection('trace', ['serialwire']);
            expect(reloaded.activeDebugger?.item?.getChild('trace')?.toObject()).toEqual([
                { 'trace-buffer': null, 'server-port': 5556 },
                { 'other-transport': null, 'custom-option': 'preserved' },
            ]);
        });

        it('rebuilds the source list for the selected target set without sharing its settings', async () => {
            const controller = await createTraceController();
            const targetName = controller.activeTargetTypeName!;
            const originalSet = controller.activeTargetSetName;
            controller.addDebugAdapterSubsection('trace', ['serialwire']);
            controller.setDebuggerParameter('trace', 'input-clock', 32000000, ['serialwire']);

            controller.setActiveTargetSet(targetName, 'other');
            controller.enableDebugger(true, 'CMSIS-DAP@pyOCD');
            expect((await getTraceSection(controller))?.subsections).toEqual([]);
            controller.addDebugAdapterSubsection('trace', ['tracebuffer']);
            expect((await getTraceSection(controller))?.subsections?.map(source => source.id)).toEqual(['tracebuffer']);

            controller.setActiveTargetSet(targetName, originalSet);
            expect((await getTraceSection(controller))?.subsections?.map(source => source.id)).toEqual(['serialwire']);
            expect(controller.activeDebugger?.getTraceSource('swo-uart')?.inputClock).toBe(32000000);
        });

        it('loads and saves nested settings by descriptor paths and prepares child switches without unregistered add choices', async () => {
            const controller = await createTraceController();
            const specification = new TextFile(path.join(tmpSolutionDir, 'nested-adapters.yml'));
            specification.text = `debug-adapters:
  - name: CMSIS-DAP@pyOCD
    template: CMSIS-DAP-pyOCD.adapter.json
    user-interface:
      - id: advanced
        section: Advanced
        yml-node: settings
        options: []
        addOptions:
          - { id: transport, name: Transport }
          - { id: other-transport, name: Other Transport }
        subsections:
          - id: transport
            section: Transport
            yml-node: transport-map
            options: []
            addOptions:
              - { id: channel, name: Channel }
              - { id: other-channel, name: Other Channel }
            subsections:
              - id: channel
                section: Channel
                yml-node: channel-map
                select: true
                options:
                  - name: Input Clock (Hz)
                    yml-node: input-clock
                    type: number
                    default: 24000000
`;
            expect(await specification.save()).toBe(ETextFileResult.Success);
            const adaptersFile = new DebugAdaptersYamlFile();
            expect(await adaptersFile.load(specification.fileName)).toBe(ETextFileResult.Success);
            controller['debugAdaptersYmlFile'] = adaptersFile;
            controller.customDebugAdapterDefaults = { 'CMSIS-DAP@pyOCD': { 'settings.transport-map.channel-map.input-clock': 48000000 } };
            const initialAdapters = await controller.refreshDebugAdapters();
            expect(initialAdapters[0]['user-interface']?.[0].addOptions).toBeUndefined();
            expect(initialAdapters[0]['user-interface']?.[0].subsections?.[0].addOptions).toBeUndefined();
            expect(initialAdapters[0]['user-interface']?.[0].subsections?.[0].subsections?.[0].select).toBe(false);
            expect(findUIOptionByYmlNode(initialAdapters[0]['user-interface']!, 'settings.transport-map.channel-map.input-clock')?.default).toBe(48000000);

            controller.setDebugAdapterSubsectionEnabled('advanced', ['transport', 'channel'], true);
            expect(controller.activeDebugger?.item?.getChild('settings')?.getChild('transport-map')?.getChild('channel-map')?.toObject())
                .toEqual({ 'input-clock': 48000000 });
            controller.setDebuggerParameter('advanced', 'input-clock', '64000000', ['transport', 'channel']);
            const settings = controller.activeDebugger?.item?.getChild('settings');
            expect(settings?.toObject()).toEqual({ 'transport-map': { 'channel-map': { 'input-clock': 64000000 } } });
            const configuredAdapters = await controller.refreshDebugAdapters();
            expect(configuredAdapters[0]['user-interface']?.[0].subsections?.[0].subsections?.[0].select).toBe(true);

            controller.setDebuggerParameter('advanced', 'input-clock', 1, ['unknown', 'channel']);
            expect(settings?.toObject()).toEqual({ 'transport-map': { 'channel-map': { 'input-clock': 64000000 } } });
            const savedPath = path.join(tmpSolutionDir, 'simple/nested.csolution.yml');
            expect(await controller.csolutionYml.save(savedPath)).toBe(ETextFileResult.Success);
            const reloaded = new ManageSolutionController();
            reloaded.csolutionService = csolutionServiceFactory();
            expect(await reloaded.loadSolution(savedPath)).toBe(ETextFileResult.Success);
            expect(reloaded.activeDebugger?.item?.getChild('settings')?.toObject()).toEqual(settings?.toObject());

            controller.setDebugAdapterSubsectionEnabled('advanced', ['transport', 'channel'], false);
            expect(settings?.getChild('transport-map')?.getChild('channel-map')).toBeUndefined();
            const disabledAdapters = await controller.refreshDebugAdapters();
            expect(disabledAdapters[0]['user-interface']?.[0].subsections?.[0].subsections?.[0].select).toBe(false);
        });
    });

    it('should initialize with default values', () => {
        const controller = new ManageSolutionController();
        expect(controller.solutionPath).toEqual('');
        expect(controller.customDebugAdapterDefaults).toEqual({});
    });

    it('detects external file changes and re-baselines both monitored files', async () => {
        const solutionPath = path.join(tmpSolutionDir, 'simple/test.csolution.yml');
        const originalSolution = fsUtils.readTextFile(solutionPath);
        const controller = new ManageSolutionController();

        await controller.loadSolution(solutionPath);
        expect(controller.hasExternalFileChanges()).toBe(false);

        try {
            fsUtils.writeTextFile(solutionPath, `${originalSolution}\n# external change`);
            fsUtils.writeTextFile(cmsisJsonFilePath, '{ "external": true }');

            expect(controller.hasExternalFileChanges()).toBe(true);
            expect(controller.hasExternalFileChanges()).toBe(false);
        } finally {
            fsUtils.writeTextFile(solutionPath, originalSolution);
        }
    });

    it('should get active target type wrap', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const activeTargetType = controller.activeTargetTypeWrap;
        expect(activeTargetType).toBeDefined();
    });

    it('should set and get active target type name', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const initialName = controller.activeTargetTypeName;
        expect(initialName).toBeDefined();

        controller.activeTargetTypeName = initialName!;
        expect(controller.activeTargetTypeName).toBe(initialName);
    });

    it('should recover from persisted empty active target type using first known target', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        controller.activeTargetTypeName = '';
        const updated = await controller.ensureActiveTargetTypeName();

        expect(updated).toBe(true);
        expect(controller.activeTargetTypeName).toBe(controller.solutionData.targets[0].name);
    });

    it('should clear persisted invalid active target type when no target types are available', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        controller.activeTargetTypeName = 'invalid-target';
        const updated = await controller['ensureActiveTargetTypeNameInKnownTargets']([]);

        expect(updated).toBe(true);
        expect(controller.cmsisJsonFile.activeTargetTypeName).toBeUndefined();
    });

    it('should get active target set name', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const activeSetName = controller.activeTargetSetName;
        expect(activeSetName).toBeDefined();
    });

    it('should get active target set wrap', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const activeSet = controller.activeTargetSetWrap;
        expect(activeSet).toBeDefined();
    });

    it('should set active target set and return true when changed', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const currentType = controller.activeTargetTypeName;
        const changed = controller.setActiveTargetSet(currentType ?? 'NewType', 'NewSet');

        expect(typeof changed).toBe('boolean');
    });

    it('should get active type and set names', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const typeAndSet = controller.getActiveTypeAndSetNames();
        expect(typeAndSet).toHaveProperty('type');
        expect(typeAndSet).toHaveProperty('set');
    });

    it('should get active debugger', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution', { debugAdapterName: 'Keil uVision' });

        controller.enableDebugger(true, 'Keil uVision');
        const debuggerInstance = controller.activeDebugger;
        expect(debuggerInstance).toBeDefined();
    });

    it('should resolve debugger name from alias', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const resolvedName = controller.resolvedDebuggerName('Keil uVision');
        expect(resolvedName).toBeDefined();
    });

    it('should enable debugger with specified name', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        controller.enableDebugger(true, 'Keil uVision');
        const debuggerName = controller.activeDebuggerName;
        expect(debuggerName).toBe('Keil uVision');
    });

    it('should disable debugger', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        controller.enableDebugger(true, 'Keil uVision');
        controller.enableDebugger(false);
        const debuggerInstance = controller.activeDebugger;
        expect(debuggerInstance).toBeUndefined();
    });

    it('should get available core names from projects', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        await controller.getAvailableCoreNames();
        const coreNames = controller.availableCoreNames;
        expect(Array.isArray(coreNames)).toBe(true);
    });

    it.each([
        { targetDevice: undefined, buildTarget: 'TEST_TARGET', buildDevice: 'BuildVendor::BuildDevice', expectedDevice: 'BuildVendor::BuildDevice' },
        { targetDevice: 'TargetVendor::TargetDevice', buildTarget: 'TEST_TARGET', buildDevice: 'BuildVendor::BuildDevice', expectedDevice: 'TargetVendor::TargetDevice' },
        { targetDevice: undefined, buildTarget: 'OTHER_TARGET', buildDevice: 'BuildVendor::BuildDevice', expectedDevice: undefined },
        { targetDevice: undefined, buildTarget: undefined, buildDevice: 'BuildVendor::BuildDevice', expectedDevice: undefined },
        { targetDevice: undefined, buildTarget: 'TEST_TARGET', buildDevice: undefined, expectedDevice: undefined },
    ])('resolves available cores with build-run fallback: $targetDevice, $buildTarget, $buildDevice', async ({ targetDevice, buildTarget, buildDevice, expectedDevice }) => {
        const controller = new ManageSolutionController();
        await controller.loadSolution(path.join(tmpSolutionDir, 'simple/test.csolution.yml'), { device: buildDevice, targetType: buildTarget });
        controller.activeTargetTypeName = 'TEST_TARGET';
        controller.activeTargetTypeWrap!.device = targetDevice;
        const service = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                device: { processors: [{ name: 'C0', core: 'Cortex-M0' }, { name: 'C1', core: 'Cortex-M1' }] },
            }),
        });
        controller.csolutionService = service;

        expect(await controller.getAvailableCoreNames()).toEqual(expectedDevice ? ['C0', 'C1'] : []);
        expect(controller.solutionData.usedCoreNames).toEqual(expectedDevice ? ['C0', 'C1'] : []);
        if (expectedDevice) {
            expect(service.getDeviceInfo).toHaveBeenCalledWith({ id: expectedDevice });
        } else {
            expect(service.getDeviceInfo).not.toHaveBeenCalled();
        }
    });

    it('gets distinct cores used by selected projects and active images', () => {
        const controller = new ManageSolutionController();
        controller['availableCoreNamesCache'] = ['M55_HE', 'M55_HP'];
        jest.spyOn(controller as unknown as { collectProjects(): ProjectSelection[] }, 'collectProjects').mockReturnValue([
            { device: 'M55_HE', selected: true },
            { device: 'M55_HP', selected: false },
            { device: 'M55_HE', selected: true },
        ] as ProjectSelection[]);
        controller.activeTargetSetWrap.addImage('app.axf').device = 'M55_HE';

        expect(controller.usedCoreNames).toEqual(['M55_HE']);
    });

    it('falls back to available cores when selected items have no processor', () => {
        const controller = new ManageSolutionController();
        controller['availableCoreNamesCache'] = ['M55_HE', 'M55_HP'];
        jest.spyOn(controller as unknown as { collectProjects(): ProjectSelection[] }, 'collectProjects').mockReturnValue([
            { selected: true },
        ] as ProjectSelection[]);

        expect(controller.usedCoreNames).toEqual(['M55_HE', 'M55_HP']);
    });

    it.each([
        { configuredStart: 'C1', expectedStart: 'C1' },
        { configuredStart: undefined, expectedStart: 'C0' },
        { configuredStart: 'stale-core', expectedStart: 'C0' },
    ])('adds an image for the effective start processor $expectedStart', async ({ configuredStart, expectedStart }) => {
        const controller = new ManageSolutionController();
        const targetSet = controller.csolutionYml.ensureTargetTypeAndSet('test-target', 'test-set');
        controller.activeTargetTypeName = 'test-target';
        controller.activeTargetTypeWrap!.device = 'TestVendor::TestDevice';
        targetSet.ensureDebugger('Test Debugger').startPname = configuredStart;
        controller.csolutionService = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                result: 'success',
                device: {
                    id: 'TestVendor::TestDevice',
                    name: 'TestDevice',
                    processors: [
                        { name: 'C0', core: 'Cortex-M0' },
                        { name: 'C1', core: 'Cortex-M1' },
                    ],
                },
            }),
        });

        expect(await controller.getEffectiveStartProcessor()).toBe(expectedStart);
        const image = await controller.addImage('images/application.axf');

        expect(image.device).toBe(expectedStart);
        expect(image.getValue('device')).toBe(`:${expectedStart}`);
    });

    it('adds an image without a processor when no debugger is configured', async () => {
        const controller = new ManageSolutionController();
        controller.csolutionYml.ensureTargetTypeAndSet('test-target', 'test-set');
        controller.activeTargetTypeName = 'test-target';
        controller.activeTargetTypeWrap!.device = 'TestVendor::TestDevice';
        const csolutionService = csolutionServiceFactory();
        controller.csolutionService = csolutionService;

        const image = await controller.addImage('images/application.axf');

        expect(image.device).toBeUndefined();
        expect(csolutionService.getDeviceInfo).not.toHaveBeenCalled();
    });

    it.each([
        { processors: [{ name: 'C0', core: 'Cortex-M0' }], expectedStart: 'C0' },
        { processors: [{ name: '', core: 'Cortex-M0' }], expectedStart: undefined },
        { processors: [], expectedStart: undefined },
    ])('resolves $expectedStart for processor metadata', async ({ processors, expectedStart }) => {
        const controller = new ManageSolutionController();
        const targetSet = controller.csolutionYml.ensureTargetTypeAndSet('test-target', 'test-set');
        controller.activeTargetTypeName = 'test-target';
        controller.activeTargetTypeWrap!.device = 'TestVendor::TestDevice';
        targetSet.ensureDebugger('Test Debugger');
        controller.csolutionService = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                result: 'success',
                device: {
                    id: 'TestVendor::TestDevice',
                    name: 'TestDevice',
                    processors,
                },
            }),
        });

        const image = await controller.addImage('images/application.axf');

        expect(image.device).toBe(expectedStart);
        expect(controller.availableCoreNames).toEqual(expectedStart ? [expectedStart] : []);
    });

    it('should get debug adapters with customized defaults', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        controller.customDebugAdapterDefaults = {
            'Keil uVision': {
                'uv4': 'c:/Custom/Path/To/uv4.exe'
            }
        };

        const adapters = await controller.debugAdapters;
        expect(Array.isArray(adapters)).toBe(true);
    });

    it('should set debugger parameter', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        controller.enableDebugger(true, 'Keil uVision');
        controller.setDebuggerParameter('section1', 'param1', 'value1');

        expect(controller.activeDebugger).toBeDefined();
    });

    it('creates a missing processor entry when setting a pname parameter', async () => {
        const controller = new ManageSolutionController();
        const targetSet = controller.csolutionYml.ensureTargetTypeAndSet('test-target', 'test-set');
        controller.activeTargetTypeName = 'test-target';
        controller.activeTargetTypeWrap!.device = 'TestVendor::TestDevice';
        const stdio = targetSet.ensureDebugger('Test Debugger').item
            ?.createChild('stdio', true)
            ?.setKind(ETreeItemKind.Sequence);
        const hpEntry = stdio?.createChild('-');
        hpEntry?.setKind(ETreeItemKind.Map).setText(undefined);
        hpEntry?.setValue('pname', 'M55_HP');
        hpEntry?.setValue('mode', 'console');
        controller.csolutionService = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                result: 'success',
                device: {
                    id: 'TestVendor::TestDevice',
                    name: 'TestDevice',
                    processors: [
                        { name: 'M55_HP', core: 'Cortex-M55' },
                        { name: 'M55_HE', core: 'Cortex-M55' },
                    ],
                },
            }),
        });

        await controller.setDebuggerParameterWithPname('stdio', 'M55_HE', 'mode', 'off');

        expect(stdio?.getChildren()).toHaveLength(2);
        expect(stdio?.getChildByValue('pname', 'M55_HP')?.getValue('mode')).toBe('console');
        expect(stdio?.getChildByValue('pname', 'M55_HE')?.getValue('mode')).toBe('off');
    });

    it.each([
        { deviceCoreNames: ['C0', 'C1'], entries: [{ mode: 'monitor' }] },
        { deviceCoreNames: ['C0'], entries: [{ mode: 'monitor' }, { mode: 'console' }] },
        { deviceCoreNames: ['C0'], entries: [{ pname: 'OtherCore', mode: 'console' }] },
    ])('preserves STDIO entries that cannot be assigned to the requested processor for device cores $deviceCoreNames', async ({ deviceCoreNames, entries }) => {
        const controller = new ManageSolutionController();
        const targetSet = controller.csolutionYml.ensureTargetTypeAndSet('test-target', 'test-set');
        controller.activeTargetTypeName = 'test-target';
        controller.activeTargetTypeWrap!.device = 'TestVendor::TestDevice';
        const stdio = targetSet.ensureDebugger('Test Debugger').item?.createChild('stdio', true);
        stdio?.fromObject(entries);
        const adaptersFile = new DebugAdaptersYamlFile();
        jest.spyOn(adaptersFile, 'debugAdapters', 'get').mockReturnValue([{
            name: 'Test Debugger',
            'user-interface': [{ section: 'Standard I/O', 'yml-node': 'stdio', 'pname-options': true, options: [] }],
        }]);
        controller['debugAdaptersYmlFile'] = adaptersFile;
        controller.csolutionService = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                device: {
                    processors: deviceCoreNames.map(name => ({ name, core: 'Cortex-M0+' })),
                },
            }),
        });

        await controller.getAvailableCoreNames();
        expect(stdio?.toObject()).toEqual(entries);

        await controller.setDebuggerParameterWithPname('stdio', 'C0', 'mode', 'file');

        expect(stdio?.toObject()).toEqual([...entries, { pname: 'C0', mode: 'file' }]);
    });

    it('should get solution data', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const solutionData = controller.solutionData;
        expect(solutionData).toHaveProperty('solutionName');
        expect(solutionData).toHaveProperty('solutionPath');
        expect(solutionData).toHaveProperty('targets');
        expect(solutionData).toHaveProperty('projects');
    });

    it('should set solution data and update targets and projects', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const originalData = controller.solutionData;
        controller.solutionData = originalData;

        const updatedData = controller.solutionData;
        expect(updatedData.solutionName).toBe(originalData.solutionName);
    });

    it('should set selected debugger with custom defaults applied', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        controller.customDebugAdapterDefaults = {
            'Keil uVision': {
                'uv4': 'c:/Custom/Path/To/uv4.exe'
            }
        };

        controller.setSelectedDebugger('Keil uVision');
        expect(controller.activeDebuggerName).toBe('Keil uVision');
    });

    it('preserves the start processor when switching adapters and saving the solution', async () => {
        const controller = new ManageSolutionController();
        expect(await controller.loadSolution(path.join(tmpSolutionDir, 'targetSet/TargetSets.csolution.yml'))).toBe(ETextFileResult.Success);
        controller.setActiveTargetSet('FRDM-K32L3A6', 'FRDM-ST-Link');
        controller.activeDebugger!.startPname = 'cm4';
        controller.csolutionService = csolutionServiceFactory({
            getDeviceInfo: jest.fn().mockResolvedValue({
                device: { processors: [{ name: 'cm0plus', core: 'Cortex-M0+' }, { name: 'cm4', core: 'Cortex-M4' }] },
            }),
        });
        controller.customDebugAdapterDefaults = {
            'CMSIS-DAP@pyOCD': { clock: 2000, protocol: 'jtag' },
        };
        const otherTargetSet = controller.activeTargetTypeWrap!.getTargetSet('CMSIS-DAP')!;
        const otherDebugger = otherTargetSet.debugger?.object;
        expect(await controller.getEffectiveStartProcessor()).toBe('cm4');
        expect(controller.usedCoreNames).toEqual(['cm0plus', 'cm4']);

        controller.setSelectedDebugger('CMSIS-DAP');

        expect(controller.activeDebugger?.object).toEqual({
            name: 'CMSIS-DAP@pyOCD',
            clock: 2000000,
            protocol: 'jtag',
            'start-pname': 'cm4',
        });
        expect(await controller.getEffectiveStartProcessor()).toBe('cm4');
        expect(otherTargetSet.debugger?.object).toEqual(otherDebugger);

        controller.setSelectedDebugger('ST-Link@pyOCD');
        expect(controller.activeDebugger?.startPname).toBe('cm4');
        const savedPath = path.join(tmpSolutionDir, 'targetSet/PreservedStart.csolution.yml');
        expect(await controller.csolutionYml.save(savedPath)).toBe(ETextFileResult.Success);
        const reloadedController = new ManageSolutionController();
        expect(await reloadedController.loadSolution(savedPath)).toBe(ETextFileResult.Success);
        reloadedController.setActiveTargetSet('FRDM-K32L3A6', 'FRDM-ST-Link');
        expect(reloadedController.activeDebugger?.startPname).toBe('cm4');
    });

    it('keeps the default processor behavior when switching adapters without a configured start processor', async () => {
        const controller = new ManageSolutionController();
        expect(await controller.loadSolution(path.join(tmpSolutionDir, 'targetSet/TargetSets.csolution.yml'))).toBe(ETextFileResult.Success);
        controller.activeDebugger!.startPname = undefined;

        controller.setSelectedDebugger('ST-Link@pyOCD');

        expect(controller.activeDebugger?.object).toEqual({
            name: 'ST-Link@pyOCD',
            clock: 4000000,
            protocol: 'swd',
        });
    });

    it('applies debugger configuration from snapshot to active target set', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const snapshot = controller.solutionData;
        const targetName = snapshot.selectedTarget?.name;
        const targetModel = snapshot.targets.find(t => t.name === targetName);
        const selectedSetName = targetModel?.selectedSet ?? snapshot.selectedTarget?.selectedSet;
        const targetSetModel = targetModel?.targetSets?.find(ts => ts.name === selectedSetName);
        expect(targetSetModel).toBeDefined();

        targetSetModel!.debugger = {
            name: 'Keil uVision',
            uv4: 'c:/Custom/Path/To/uv4.exe'
        };

        controller.solutionData = snapshot;

        expect(controller.activeTargetSetWrap.debugger?.object).toEqual(
            expect.objectContaining({
                name: 'Keil uVision',
                uv4: 'c:/Custom/Path/To/uv4.exe'
            })
        );
    });

    it('removes existing debugger when snapshot target set has no debugger', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        controller.enableDebugger(true, 'Keil uVision');
        expect(controller.activeTargetSetWrap.debugger).toBeDefined();

        const snapshot = controller.solutionData;
        const targetName = snapshot.selectedTarget?.name;
        const targetModel = snapshot.targets.find(t => t.name === targetName);
        const selectedSetName = targetModel?.selectedSet ?? snapshot.selectedTarget?.selectedSet;
        const targetSetModel = targetModel?.targetSets?.find(ts => ts.name === selectedSetName);
        expect(targetSetModel).toBeDefined();

        targetSetModel!.debugger = undefined;

        controller.solutionData = snapshot;

        expect(controller.activeTargetSetWrap.debugger).toBeUndefined();
    });

    describe('debug adapter section switches', () => {
        /** Loads real descriptors with switchable and fixed sections for toggle and field-edit checks. */
        async function createController(select = false): Promise<ManageSolutionController> {
            const specification = new TextFile(path.join(tmpSolutionDir, 'section-switches.yml'));
            specification.text = `debug-adapters:
  - name: Test Adapter
    template: test.adapter.json
    user-interface:
      - id: optional
        section: Optional
        yml-node: optional-settings
        select: ${select}
        options:
          - name: Port
            yml-node: port
            type: number
            default: 3333
        subsections:
          - section: Child
            yml-node: child
            options: []
      - section: Fixed
        yml-node: fixed-settings
        options:
          - name: Port
            yml-node: port
            type: number
            default: 4444
`;
            expect(await specification.save()).toBe(ETextFileResult.Success);
            const adaptersFile = new DebugAdaptersYamlFile();
            expect(await adaptersFile.load(specification.fileName)).toBe(ETextFileResult.Success);

            const controller = new ManageSolutionController();
            controller.csolutionService = csolutionServiceFactory();
            expect(await controller.loadSolution(path.join(tmpSolutionDir, 'simple/test.csolution.yml'))).toBe(ETextFileResult.Success);
            controller['debugAdaptersYmlFile'] = adaptersFile;
            controller.enableDebugger(true, 'Test Adapter');
            controller.customDebugAdapterDefaults = { 'Test Adapter': { 'optional-settings.port': 5555 } };
            return controller;
        }

        it.each([false, true])('toggles a section with select=%s and applies its customized defaults', async select => {
            const controller = await createController(select);
            expect((await controller.refreshDebugAdapters())[0]['user-interface']?.[0].select).toBe(false);

            await controller.toggleDebugAdapterSection('optional');
            expect(controller.activeDebugger?.item?.getChild('optional-settings')?.toObject()).toEqual({ port: '5555' });
            expect(controller.activeDebugger?.item?.getChild('optional')).toBeUndefined();
            expect((await controller.refreshDebugAdapters())[0]['user-interface']?.[0].select).toBe(true);

            await controller.toggleDebugAdapterSection('optional');
            expect(controller.activeDebugger?.item?.getChild('optional-settings')).toBeUndefined();
            expect((await controller.refreshDebugAdapters())[0]['user-interface']?.[0].select).toBe(false);
        });

        it.each(['optional', 'optional-settings'])('initializes defaults when a root field addresses %s', async section => {
            const controller = await createController();

            await controller.ensureDebugAdapterSection(section);
            controller.setDebuggerParameter('optional-settings', 'host', 'example');

            expect(controller.activeDebugger?.item?.getChild('optional-settings')?.toObject()).toEqual({ port: '5555', host: 'example' });
            expect(controller.activeDebugger?.item?.getChild('optional')).toBeUndefined();
        });

        it('ignores fixed and unknown sections without creating or removing configuration', async () => {
            const controller = await createController();
            const initial = controller.activeDebugger?.object;
            await controller.toggleDebugAdapterSection('fixed-settings');
            await controller.toggleDebugAdapterSection('unknown');
            expect(controller.activeDebugger?.object).toEqual(initial);

            await controller.ensureDebugAdapterSection('fixed-settings');
            const configured = controller.activeDebugger?.object;
            await controller.refreshDebugAdapters();
            await controller.toggleDebugAdapterSection('fixed-settings');
            expect(controller.activeDebugger?.object).toEqual(configured);
        });

        it('creates fixed sections with defaults for field edits and preserves them on repeated ensure calls', async () => {
            const controller = await createController();
            await controller.ensureDebugAdapterSection('fixed-settings');
            expect(controller.activeDebugger?.item?.getChild('fixed-settings')?.toObject()).toEqual({ port: '4444' });

            controller.setDebuggerParameter('fixed-settings', 'port', 6666);
            await controller.ensureDebugAdapterSection('fixed-settings');
            expect(controller.activeDebugger?.item?.getChild('fixed-settings')?.toObject()).toEqual({ port: '6666' });
        });
    });

    it('expands pname options for multiple cores', () => {
        const controller = new ManageSolutionController();
        const section: UISection = {
            section: 'test',
            'yml-node': 'section1',
            'pname-options': true,
            options: [
                { name: 'Port', 'yml-node': 'port', type: 'string', default: '3333' }
            ]
        };

        const options = controller['expandPnameOptions'](section, ['core0', 'core1']);
        expect(options).toHaveLength(2);
        expect(options.map((opt: { pname?: string }) => opt.pname)).toEqual(['core0', 'core1']);
    });

    it('builds per-core defaults when pname options are enabled', () => {
        const controller = new ManageSolutionController();
        const section: UISection = {
            section: 'test',
            'yml-node': 'section1',
            'pname-options': true,
            options: [
                { name: 'Port', 'yml-node': 'port', type: 'string', default: '3333' },
                { name: 'Host', 'yml-node': 'host', type: 'string', default: 'localhost' }
            ]
        };

        const defaults = controller['buildSectionDefaults'](section, ['core0', 'core1']);
        expect(defaults).toEqual({
            core0: { pname: 'core0', port: '3333', host: 'localhost' },
            core1: { pname: 'core1', port: '3333', host: 'localhost' }
        });
    });

    it('builds empty-core defaults when no cores are available', () => {
        const controller = new ManageSolutionController();
        const section: UISection = {
            section: 'test',
            'yml-node': 'section1',
            'pname-options': true,
            options: [
                { name: 'Port', 'yml-node': 'port', type: 'string', default: '3333' }
            ]
        };

        const defaults = controller['buildSectionDefaults'](section, []);
        expect(defaults).toEqual({
            '': { port: '3333' }
        });
    });

    it('should add project context when project is selected', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const targetSetWrap = controller.activeTargetSetWrap;
        const projects: ProjectSelection[] = [
            {
                name: 'TestProject',
                path: 'test/path',
                selected: true,
                selectedBuildType: 'Debug',
                buildTypes: ['Debug', 'Release'],
                device: 'TestDevice',
                projectType: 'library'
            }
        ];

        controller['updateSelectedProjects'](targetSetWrap, projects);

        const projectContext = targetSetWrap.findProjectContext('TestProject');
        expect(projectContext).toBeDefined();
        expect(projectContext?.name).toBe('TestProject.Debug');
    });

    it('should remove project context when project is deselected', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const targetSetWrap = controller.activeTargetSetWrap;
        // First add a project
        const projectsAdd: ProjectSelection[] = [
            {
                name: 'TestProject',
                path: 'test/path',
                selected: true,
                selectedBuildType: 'Debug',
                buildTypes: ['Debug', 'Release'],
                device: 'TestDevice',
                projectType: 'library'
            }
        ];
        controller['updateSelectedProjects'](targetSetWrap, projectsAdd);

        // Then remove it
        const projectsRemove: ProjectSelection[] = [
            {
                name: 'TestProject',
                path: 'test/path',
                selected: false,
                selectedBuildType: 'Debug',
                buildTypes: ['Debug', 'Release'],
                device: 'TestDevice',
                projectType: 'library'
            }
        ];
        controller['updateSelectedProjects'](targetSetWrap, projectsRemove);

        const projectContext = targetSetWrap.findProjectContext('TestProject');
        expect(projectContext).toBeUndefined();
    });

    it('should update project context name with selected build type', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const targetSetWrap = controller.activeTargetSetWrap;
        const projects: ProjectSelection[] = [
            {
                name: 'TestProject',
                path: 'test/path',
                selected: true,
                selectedBuildType: 'Release',
                buildTypes: ['Debug', 'Release'],
                device: 'TestDevice',
                projectType: 'library'
            }
        ];

        controller['updateSelectedProjects'](targetSetWrap, projects);

        const projectContext = targetSetWrap.findProjectContext('TestProject');
        expect(projectContext?.name).toBe('TestProject.Release');
    });

    it('should update project load type', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const targetSetWrap = controller.activeTargetSetWrap;
        const projects: ProjectSelection[] = [
            {
                name: 'TestProject',
                path: 'test/path',
                selected: true,
                selectedBuildType: 'Debug',
                buildTypes: ['Debug', 'Release'],
                device: 'TestDevice',
                projectType: 'library'
            }
        ];

        controller['updateSelectedProjects'](targetSetWrap, projects);

        const projectContext = targetSetWrap.findProjectContext('TestProject');
        expect(projectContext?.load).toBe('image+symbols');
    });

    it('should handle multiple projects in one call', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const targetSetWrap = controller.activeTargetSetWrap;
        const projects: ProjectSelection[] = [
            {
                name: 'Project1',
                path: 'test/path1',
                selected: true,
                load: 'image+symbols',
                selectedBuildType: 'Debug',
                buildTypes: ['Debug'],
                device: 'Device1',
                projectType: 'library'
            },
            {
                name: 'Project2',
                path: 'test/path2',
                selected: true,
                selectedBuildType: 'Release',
                buildTypes: ['Release'],
                device: 'Device2',
                projectType: 'executable'
            }
        ];

        controller['updateSelectedProjects'](targetSetWrap, projects);

        const project1Context = targetSetWrap.findProjectContext('Project1');
        const project2Context = targetSetWrap.findProjectContext('Project2');
        expect(project1Context).toBeDefined();
        expect(project2Context).toBeDefined();
        expect(project1Context?.name).toBe('Project1.Debug');
        expect(project2Context?.name).toBe('Project2.Release');
    });

    it('should change project build type when updating existing project', async () => {
        const controller = new ManageSolutionController();
        await controller.loadSolution('test-resources/solutions/solution-with-debuggers.csolution');

        const targetSetWrap = controller.activeTargetSetWrap;
        const projectsDebug: ProjectSelection[] = [
            {
                name: 'TestProject',
                path: 'test/path',
                selected: true,
                selectedBuildType: 'Debug',
                buildTypes: ['Debug', 'Release'],
                device: 'TestDevice',
                projectType: 'library'
            }
        ];

        controller['updateSelectedProjects'](targetSetWrap, projectsDebug);
        let projectContext = targetSetWrap.findProjectContext('TestProject');
        expect(projectContext?.name).toBe('TestProject.Debug');

        const projectsRelease: ProjectSelection[] = [
            {
                name: 'TestProject',
                path: 'test/path',
                selected: true,
                selectedBuildType: 'Release',
                buildTypes: ['Debug', 'Release'],
                device: 'TestDevice',
                projectType: 'library'
            }
        ];

        controller['updateSelectedProjects'](targetSetWrap, projectsRelease);
        projectContext = targetSetWrap.findProjectContext('TestProject');
        expect(projectContext?.name).toBe('TestProject.Release');
    });
});
