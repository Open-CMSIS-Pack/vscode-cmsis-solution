/**
 * Copyright 2023-2026 Arm Limited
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

import 'jest';
import { Disposable, ExtensionContext } from 'vscode';
import { CsolutionExtensionImpl } from './csolution-extension';
import { BuildTaskProvider } from '../tasks/build/build-task-provider';
import { SolutionCreator } from '../solutions/solution-creator';
import { DataManager } from '../data-manager/data-manager';

describe('CsolutionExtension', () => {
    let extension: CsolutionExtensionImpl;
    let context: { subscriptions: Disposable[] };
    const getBuildResult = jest.fn();
    const getPyocdTaskResult = jest.fn();

    beforeEach(async () => {
        context = { subscriptions: [] };

        extension = new CsolutionExtensionImpl(
            {} as SolutionCreator,
            { getBuildResult } as unknown as BuildTaskProvider,
            {} as DataManager,
            { getCsolution: jest.fn(), getDocManager: jest.fn(), getRpcData: jest.fn(), onDidChangeLoadState: jest.fn(), loadState: {} },
            { getPacksInfo: jest.fn() },
            { getToolsEnvironment: jest.fn(), getToolchains: jest.fn() },
            { executeCommand: jest.fn() },
            { convertSolution: jest.fn() },
            { getClangdContext: jest.fn(), setClangdContext: jest.fn() },
            { loadAndDebug: jest.fn(), attachDebugger: jest.fn() },
            { getPyocdTaskResult },
        );

        await extension.activate(context as unknown as ExtensionContext);
    });

    const commandGetters = [
        'getDocuments', 'addDocument', 'downloadDocument', 'requestDocument', 'importDocument', 'removeLocalCopy', 'removeDocument', 'clearDocumentRequest',
        'convertSolution', 'getSolutionFile', 'getActiveTarget', 'getDeviceName', 'getBoardName',
        'getDfpName', 'getBspName', 'getDfpPath', 'getBspPath', 'getPackRootPath', 'getCbuildRunFile',
        'getClangdContext', 'setClangdContext', 'loadAndDebug', 'attachDebugger',
    ];

    it('returns the APIv2', () => {
        const api = extension.getApi(2);
        expect(api.getBoards).toBeDefined();
        for (const method of ['getPyocdTaskResult', 'getBuildResult', 'getDebuggers', 'getToolchains', 'getToolsEnvironment', 'getTargets', 'setActiveTarget', 'activateSolution', 'deactivateSolution', ...commandGetters]) {
            expect(api).not.toHaveProperty(method);
        }
    });

    it('returns independent V3 instances with the established operations', () => {
        const api = extension.getApi(3);
        expect(api).not.toBe(extension.getApi(3));
        expect(api).not.toBe(extension.getApi(2));
        for (const method of ['getPyocdTaskResult', 'getBuildResult', 'getDebuggers', 'getToolchains', 'getBoards', 'getDevices', 'getDraftProjects', 'createNewSolution', 'build', 'getToolsEnvironment', 'getPacks', 'installPacks', 'getTargets', 'setActiveTarget', 'activateSolution', 'deactivateSolution', ...commandGetters]) {
            expect(api).toHaveProperty(method, expect.any(Function));
        }
    });

    it('shares build result lookup across V3 API instances', () => {
        const execution = { task: {} as import('vscode').Task, terminate: jest.fn() };
        const result = Promise.resolve({ exitCode: 0, output: 'compiled' });
        getBuildResult.mockReturnValue(result);

        expect(extension.getApi(3).getBuildResult(execution)).toBe(result);
        expect(extension.getApi(3).getBuildResult(execution)).toBe(result);
        expect(getBuildResult).toHaveBeenCalledWith(execution);
    });

    it('shares task result lookup across V3 API instances', () => {
        const execution = { task: {} as import('vscode').Task, terminate: jest.fn() };
        const result = Promise.resolve({ exitCode: 130, output: 'stopped' });
        getPyocdTaskResult.mockReturnValue(result);
        expect(extension.getApi(3).getPyocdTaskResult(execution)).toBe(result);
        expect(extension.getApi(3).getPyocdTaskResult(execution)).toBe(result);
        expect(getPyocdTaskResult).toHaveBeenCalledWith(execution);
    });

    it.each([1, 4, 0])('rejects unsupported version %s', version => {
        expect(() => (extension.getApi as (version: number) => unknown)(version))
            .toThrow(`No API version ${version} found`);
    });

    it('disposes', () => {
        const apiV2 = extension.getApi(2);
        const apiV3 = extension.getApi(3);
        const disposeV2 = jest.spyOn(apiV2 as typeof apiV2 & Disposable, 'dispose');
        const disposeV3 = jest.spyOn(apiV3, 'dispose');
        context.subscriptions.forEach(({ dispose }) => dispose());
        expect(disposeV2).toHaveBeenCalledTimes(1);
        expect(disposeV3).toHaveBeenCalledTimes(1);
    });
});
