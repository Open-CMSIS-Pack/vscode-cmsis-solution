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

import fs from 'fs';
import * as path from 'path';
import Ajv from 'ajv';
import * as vscodeUtils from '../utils/vscode-utils';
import * as fsUtils from '../utils/fs-utils';
import { CmsisSettingsJsonFile, ContextSelectionSettings } from './cmsis-settings-json-file';
import { TestDataHandler } from '../__test__/test-data';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';


describe('WorkspaceSettingsService', () => {
    const cmsisSettingsSchema = JSON.parse(fs.readFileSync(
        path.join(__dirname, '../../schemas/cmsis-settings.schema.json'),
        'utf8',
    ));
    const validateCmsisSettings = new Ajv({ strict: true }).compile(cmsisSettingsSchema);
    const testDataHandler = new TestDataHandler();
    const testDir = testDataHandler.tmpDir;
    const testFile = 'cmsis.json';
    const testFilePath = path.join(testDir, '.vscode', testFile);
    let cmsisJson: CmsisSettingsJsonFile;

    beforeAll(() => {
        jest.spyOn(vscodeUtils, 'getWorkspaceFolder').mockReturnValue(testDir);
    });


    beforeEach(() => {
        cmsisJson = new CmsisSettingsJsonFile(testFilePath);
    });

    afterEach(() => {
        testDataHandler.rmFile(testFilePath);
    });

    afterAll(() => {
        testDataHandler.dispose();
        jest.restoreAllMocks();
    });

    it('should set and get settings object', () => {
        const settings: ContextSelectionSettings = { selectedTargetSet: 'foo' };
        cmsisJson.setSettings(settings);
        const result = cmsisJson.getSettings();
        expect(result.selectedTargetSet).toBe('foo');
    });

    it('should get and set a single setting', () => {
        cmsisJson.set('root.selectedTargetSet', 'bar');
        const value = cmsisJson.get('root.selectedTargetSet');
        expect(value).toBe('bar');
    });

    it.each([
        { targetSet: undefined, expectedTarget: 'MyTarget' },
        { targetSet: 'MySet', expectedTarget: 'MyTarget@MySet' },
    ])('should write informative active selection for target set $targetSet', ({ targetSet, expectedTarget }) => {
        cmsisJson.solutionPath = path.join(testDir, 'solutions', 'MySolution.csolution.yml');

        cmsisJson.setActiveSelection('MyTarget', targetSet);

        expect(cmsisJson.getSettings()).toEqual({
            activeSolution: '../solutions/MySolution.csolution.yml',
            activeTarget: expectedTarget,
        });
        expect(validateCmsisSettings(cmsisJson.getSettings())).toBe(true);
    });

    it('writes the active solution without an active target', () => {
        const solutionPath = path.join(testDir, 'solutions', 'MySolution.csolution.yml');
        cmsisJson.solutionPath = solutionPath;

        cmsisJson.setActiveSolution();

        expect(cmsisJson.getSettings()).toEqual({
            activeSolution: '../solutions/MySolution.csolution.yml',
        });
    });

    it('keeps state and solution keys independent when switching workspace folders', async () => {
        const firstFolder = path.join(testDir, 'first');
        const secondFolder = path.join(testDir, 'second');
        jest.mocked(vscodeUtils.getWorkspaceFolder).mockImplementation(solutionPath =>
            solutionPath?.startsWith(secondFolder) ? secondFolder : firstFolder);
        const settings = new CmsisSettingsJsonFile();
        const firstSolution = path.join(firstFolder, 'solutions', 'App.csolution.yml');
        const secondSolution = path.join(secondFolder, 'solutions', 'App.csolution.yml');
        try {
            settings.solutionPath = firstSolution;
            settings.activeTargetTypeName = 'FirstTarget';
            settings.setActiveSolution();
            expect(await settings.save()).toBe(ETextFileResult.Success);

            settings.solutionPath = secondSolution;
            expect(settings.fileName).toBe(path.join(secondFolder, '.vscode', 'cmsis.json'));
            expect(settings.solutionDisplayName).toBe('solutions/App');
            expect(settings.activeTargetTypeName).toBeUndefined();
            settings.activeTargetTypeName = 'SecondTarget';
            settings.setActiveSolution();
            expect(await settings.save()).toBe(ETextFileResult.Success);

            settings.solutionPath = firstSolution;
            expect(await settings.load()).toBe(ETextFileResult.Success);
            expect(settings.activeTargetTypeName).toBe('FirstTarget');
            expect(settings.get('activeSolution')).toBe('../solutions/App.csolution.yml');
            settings.solutionPath = secondSolution;
            expect(await settings.load()).toBe(ETextFileResult.Success);
            expect(settings.activeTargetTypeName).toBe('SecondTarget');
        } finally {
            jest.mocked(vscodeUtils.getWorkspaceFolder).mockReturnValue(testDir);
        }
    });

    it('persists a nested solution under its owning workspace folder with folder-relative keys', () => {
        const owningFolder = path.join(testDir, 'B');
        jest.mocked(vscodeUtils.getWorkspaceFolder).mockReturnValue(owningFolder);
        try {
            const settings = new CmsisSettingsJsonFile();
            settings.solutionPath = path.join(owningFolder, 'examples', 'Blinky', 'Blinky.csolution.yml');

            expect(settings.fileName).toBe(path.join(owningFolder, '.vscode', 'cmsis.json'));
            expect(settings.solutionDisplayName).toBe('examples/Blinky/Blinky');

            settings.activeTargetTypeName = 'Target';
            expect(settings.get('targetSet.examples/Blinky/Blinky.activeTargetType')).toBe('Target');
        } finally {
            jest.mocked(vscodeUtils.getWorkspaceFolder).mockReturnValue(testDir);
        }
    });

    it('falls back to the solution directory outside every workspace folder', () => {
        jest.mocked(vscodeUtils.getWorkspaceFolder).mockImplementation(filePath => filePath ? '' : testDir);
        try {
            const settings = new CmsisSettingsJsonFile();
            const solutionDir = path.join(testDir, 'standalone', 'App');
            settings.solutionPath = path.join(solutionDir, 'App.csolution.yml');

            expect(settings.fileName).toBe(path.join(solutionDir, '.vscode', 'cmsis.json'));
            expect(settings.solutionDisplayName).toBe('App');
        } finally {
            jest.mocked(vscodeUtils.getWorkspaceFolder).mockReturnValue(testDir);
        }
    });

    it('preserves an explicitly supplied settings path for a solution in another folder', () => {
        cmsisJson.solutionPath = path.join(testDir, 'other', 'App.csolution.yml');

        expect(cmsisJson.fileName).toBe(testFilePath);
    });

    it('validates persisted target selections against the CMSIS settings schema', () => {
        cmsisJson.setSettings({
            activeSolution: '../solutions/MySolution.csolution.yml',
            activeTarget: 'MyTarget@MySet',
            targetSet: {
                'solutions/MySolution': {
                    activeTargetType: 'MyTarget',
                    MyTarget: 0,
                },
            },
        });

        expect(validateCmsisSettings(cmsisJson.getSettings())).toBe(true);
    });

    it('should return undefined for missing setting', async () => {
        expect(cmsisJson.get('selectedTargetSet')).toBeUndefined();
        const res = await cmsisJson.getAndDelete('selectedTargetSet');
        expect(res).toBeUndefined();
    });

    it('should create settings file in .vscode directory of workspace folder', async () => {
        cmsisJson.setSettings({ foo: 'bar' });
        let result = await cmsisJson.save(); // will automatically create file if needed
        expect(result).toBe(ETextFileResult.Success);
        const exists = fsUtils.fileExists(testFilePath);
        expect(exists).toBe(true);
        result = await cmsisJson.load();
        expect(result).toBe(ETextFileResult.Unchanged);
        // test reset setting
        let val = await cmsisJson.getAndDelete('foo');
        expect(val).toBe('bar');
        val = await cmsisJson.getAndDelete('foo');
        expect(val).toBeUndefined();
        result = await cmsisJson.load();
        expect(result).toBe(ETextFileResult.Unchanged); // getAndDelete updated the file
        val = await cmsisJson.getAndDelete('foo');
        expect(val).toBeUndefined();
    });

    describe('WorkspaceSettingsService.get', () => {

        it.each([
            [undefined],
            [''],
            ['missing'],
            ['nested.missing'],
            ['foo.inner'],
        ])('should return undefined for missing or invalid key "%s"', (key) => {
            cmsisJson.setSettings({ foo: 'bar', nested: { inner: 'baz' } });
            expect(cmsisJson.get(key as string)).toBeUndefined();
        });

        it('should read top-level string value', () => {
            cmsisJson.setSettings({ foo: 'bar' });
            expect(cmsisJson.get('foo')).toBe('bar');
        });

        it('should read top-level number value', () => {
            cmsisJson.setSettings({ num: 42 });
            expect(cmsisJson.get('num')).toBe(42);
        });

        it('should read nested value using dot notation', () => {
            cmsisJson.setSettings({ nested: { inner: 'baz' } });
            expect(cmsisJson.get('nested.inner')).toBe('baz');
        });

        it('should return object for nested object value', () => {
            cmsisJson.setSettings({ nested: { inner: { deep: 'value' } } });
            expect(cmsisJson.get('nested.inner.deep')).toEqual('value');
        });

        it('should return undefined if a key does not exist', () => {
            cmsisJson.setSettings({ foo: 'bar', nested: { inner: undefined } });
            expect(cmsisJson.get('foo.nested.inner.deep')).toBeUndefined();
        });
    });

    describe('WorkspaceSettingsService.set', () => {

        it('should write a top-level string value', () => {
            cmsisJson.set('foo', 'bar');
            const settings = cmsisJson.getSettings();
            expect(settings.foo).toBe('bar');
        });

        it('should write a top-level number value', () => {
            cmsisJson.set('num', 123);
            const settings = cmsisJson.getSettings();
            expect(settings.num).toBe(123);
        });

        it('should write a nested value using dot notation', () => {
            cmsisJson.set('nested.inner', 'baz');
            const settings = cmsisJson.getSettings();
            expect(settings.nested).toBeDefined();
            expect((settings.nested as ContextSelectionSettings).inner).toBe('baz');
        });

        it('should overwrite existing value', () => {
            cmsisJson.set('foo', 'bar');
            cmsisJson.set('foo', 'baz');
            const settings = cmsisJson.getSettings();
            expect(settings.foo).toBe('baz');
        });

        it('should create nested objects if they do not exist', () => {
            cmsisJson.set('a.b.c', 'value');
            const settings = cmsisJson.getSettings();
            expect(settings.a).toBeDefined();
            expect(((settings.a as ContextSelectionSettings).b as ContextSelectionSettings).c).toBe('value');
        });

        it('should do nothing if key is undefined', () => {
            cmsisJson.clear();
            cmsisJson.set(undefined as unknown as string, 'bar');
            const settings = cmsisJson.getSettings();
            expect(settings).toEqual({});
        });

        it('should do nothing if key is empty string', () => {
            cmsisJson.clear();
            cmsisJson.set('', 'bar');
            const settings = cmsisJson.getSettings();
            expect(settings).toEqual({});
        });

        it('should overwrite nested value', () => {
            cmsisJson.set('nested.inner', 'foo');
            cmsisJson.set('nested.inner', 'bar');
            const settings = cmsisJson.getSettings();
            expect((settings.nested as ContextSelectionSettings).inner).toBe('bar');
        });

        it('should handle writing undefined value', () => {
            cmsisJson.set('foo', undefined);
            const settings = cmsisJson.getSettings();
            expect(settings.foo).toBeUndefined();
        });

        it('should overwrite non-object with object when writing nested value', () => {
            cmsisJson.set('foo', 'bar');
            cmsisJson.set('foo.inner', 'baz');
            const settings = cmsisJson.getSettings();
            expect(typeof settings.foo).toBe('object');
            expect((settings.foo as ContextSelectionSettings).inner).toBe('baz');
        });
    });
});
