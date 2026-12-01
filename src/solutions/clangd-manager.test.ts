/**
 * Copyright 2022-2026 Arm Limited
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
import * as path from 'path';
import yaml from 'yaml';
import { clangDActiveContextKey, ClangdManager } from './clangd-manager';
import { MockConfigurationProvider, configurationProviderFactory } from '../vscode-api/configuration-provider.factories';
import { ArmclangDefineGetter } from './intellisense/armclang-define-getter';
import { waitTimeout } from '../__test__/test-waits';
import { workspaceFsProviderFactory } from '../vscode-api/workspace-fs-provider.factories';
import { CONFIG_CLANGD_ARGUMENTS, CONFIG_CLANGD_EXTNAME, CONFIG_CLANGD_GENERATE_SETUP } from '../manifest';
import { MockCommandsProvider, commandsProviderFactory } from '../vscode-api/commands-provider.factories';
import { MockSolutionManager, solutionManagerFactory } from './solution-manager.factories';
import { CompileCommandsParser } from './intellisense/compile-commands-parser';
import { commands, ExtensionContext, Memento, WorkspaceFolder, workspace } from 'vscode';
import { URI } from 'vscode-uri';
import { mementoFactory } from '../vscode-api/memento.factories';
import { faker } from '@faker-js/faker';
import { ContextDescriptor } from './descriptors/descriptors';
import { CSolution } from './csolution';
import { CbuildIdxFile } from './files/cbuild-idx-file';
import { CbuildFile } from './files/cbuild-file';
import { CSolutionYamlFile } from './files/csolution-yaml-file';
import { CProjectYamlFile } from './files/cproject-yaml-file';

type MockArmclangDefineGetter = jest.Mocked<ArmclangDefineGetter>;
type MockCompileCommandsParser = jest.Mocked<Pick<CompileCommandsParser, 'getAllIncludeCommands'>>;
const mockFs = workspaceFsProviderFactory();
const TEST_DEBOUNCE_MILLIS = 1;

describe('ClangdManager', () => {
    let clangdManager: ClangdManager;
    let stubWorkspaceState: Memento;
    let mockSolutionManager: MockSolutionManager;
    let mockConfigurationProvider: MockConfigurationProvider;

    const mockCommandsProvider: MockCommandsProvider = commandsProviderFactory();
    const mockArmclangDefineGetter: MockArmclangDefineGetter = { getClangdDefineFlags: jest.fn() } as unknown as MockArmclangDefineGetter;
    const mockCompileCommandsParser: MockCompileCommandsParser = { getAllIncludeCommands: jest.fn() } as unknown as MockCompileCommandsParser;

    const rootPath = path.join(__dirname, 'some', 'path');
    const solutionPath = path.join(rootPath, 'solution.csolution.yml');
    let activeContexts: ContextDescriptor[];

    const compileCommandsDirFlag = (projectPath: string | undefined) => '--compile-commands-dir=${workspaceFolder}'
        + '/' + path.relative(rootPath, path.join(path.dirname(projectPath!), 'out')).split(path.sep).join('/');

    beforeEach(async () => {
        activeContexts = [
            {
                displayName: 'Project1.BuildType-1+TargetType-1',
                targetType: 'TargetType-1',
                buildType: 'BuildType-1',
                projectPath: path.join(rootPath, 'Project1', 'Project1.cproject.yml'),
                projectName: 'Project1',
            },
            {
                displayName: 'Project2.BuildType-2+TargetType-1',
                targetType: 'TargetType-1',
                buildType: 'BuildType-2',
                projectPath: path.join(rootPath, 'Project2', 'Project2.cproject.yml'),
                projectName: 'Project2',
            }
        ];
        (workspace as { workspaceFolders?: WorkspaceFolder[] }).workspaceFolders = [{ uri: URI.file(rootPath), name: 'path', index: 0 }];
        mockConfigurationProvider = configurationProviderFactory({
            [CONFIG_CLANGD_GENERATE_SETUP]: true,
            [CONFIG_CLANGD_ARGUMENTS]: [],
        });

        const mockCSolution = {} as jest.Mocked<CSolution>;
        mockCSolution.solutionPath = solutionPath;
        mockCSolution.getContextDescriptors = jest.fn().mockReturnValue(activeContexts);
        mockCSolution.getContextDescriptor = jest.fn(
            projectPath => activeContexts.find(context => context.projectPath === projectPath) ?? activeContexts[0]
        );
        mockCSolution.cbuildIdxFile = new CbuildIdxFile();
        mockCSolution.cbuildIdxFile.activeContexts.push(...activeContexts);
        for (const context of activeContexts) {
            if (context.projectPath) {
                const cbuildFile = new CbuildFile(path.join(path.dirname(context.projectPath), `${context.displayName}.cbuild.yml`));
                cbuildFile.ensureTopItem('build').createChild('output-dirs').setValue('outdir', 'out');
                mockCSolution.cbuildIdxFile.cbuildFiles.set(context.displayName, cbuildFile);
            }
        }

        mockSolutionManager = solutionManagerFactory({
            getCsolution: jest.fn(() => mockCSolution),
        });

        clangdManager = new ClangdManager(
            mockSolutionManager,
            mockConfigurationProvider,
            mockArmclangDefineGetter,
            mockCompileCommandsParser,
            mockFs,
            mockCommandsProvider,
            TEST_DEBOUNCE_MILLIS,
        );

        const defineFlags = [
            '-D__ARMCC_VERSION=6210000',
            '-D__ARMCOMPILER_VERSION=6210000'
        ];
        const includeFlags = [
            '-I/fake/path/a',
            '-I/fake/path/b',
        ];
        mockArmclangDefineGetter.getClangdDefineFlags.mockResolvedValue(defineFlags);
        mockCompileCommandsParser.getAllIncludeCommands.mockResolvedValue(includeFlags);

        jest.clearAllMocks();
        stubWorkspaceState = mementoFactory();
        await clangdManager.activate({ workspaceState: stubWorkspaceState, subscriptions: [] } as unknown as ExtensionContext);
    });

    afterEach(() => {
        (workspace as { workspaceFolders?: WorkspaceFolder[] }).workspaceFolders = undefined;
    });

    it('uses the workspace folder without a suffix for a database at the workspace root', async () => {
        await (clangdManager as unknown as {
            updateWorkspaceClangdConfig: (compileCommands: URI) => Promise<void>;
        }).updateWorkspaceClangdConfig(URI.file(path.join(rootPath, 'compile_commands.json')));

        expect(mockConfigurationProvider.setConfigVariable).toHaveBeenCalledWith(
            CONFIG_CLANGD_ARGUMENTS, ['--compile-commands-dir=${workspaceFolder}'], CONFIG_CLANGD_EXTNAME, true,
        );
    });

    it.each([
        ['outside', path.join(path.dirname(rootPath), 'outside', 'out')],
        ['sibling', `${rootPath}-other${path.sep}out`],
    ])('uses an absolute database directory for %s paths', async (_, directory) => {
        await (clangdManager as unknown as {
            updateWorkspaceClangdConfig: (compileCommands: URI) => Promise<void>;
        }).updateWorkspaceClangdConfig(URI.file(path.join(directory, 'compile_commands.json')));

        expect(mockConfigurationProvider.setConfigVariable).toHaveBeenCalledWith(
            CONFIG_CLANGD_ARGUMENTS, [expect.lowercaseEquals(`--compile-commands-dir=${directory}`)], CONFIG_CLANGD_EXTNAME, true,
        );
    });

    it('uses an absolute database directory when no workspace folder is available', async () => {
        (workspace as { workspaceFolders?: WorkspaceFolder[] }).workspaceFolders = undefined;
        const directory = path.join(rootPath, 'Project1', 'out');

        await (clangdManager as unknown as {
            updateWorkspaceClangdConfig: (compileCommands: URI) => Promise<void>;
        }).updateWorkspaceClangdConfig(URI.file(path.join(directory, 'compile_commands.json')));

        expect(mockConfigurationProvider.setConfigVariable).toHaveBeenCalledWith(
            CONFIG_CLANGD_ARGUMENTS, [expect.lowercaseEquals(`--compile-commands-dir=${directory}`)], CONFIG_CLANGD_EXTNAME, true,
        );
    });

    it('generates a clangd file for each context when the context list changes and the auto generate configuration is true', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();

        await waitTimeout();

        expect(mockFs.writeUtf8File).toHaveBeenCalledTimes(2);

        expect(mockConfigurationProvider.setConfigVariable).toHaveBeenCalledWith(
            CONFIG_CLANGD_ARGUMENTS,
            [expect.lowercaseEquals(compileCommandsDirFlag(activeContexts[0].projectPath))],
            CONFIG_CLANGD_EXTNAME,
            true,
        );

        const state = stubWorkspaceState.get<Record<string, string>>(clangDActiveContextKey);
        const solutionPath = mockSolutionManager!.getCsolution()!.solutionPath;
        expect(state).toBeDefined();
        expect(solutionPath in state!).toBeTruthy();
        expect(state![solutionPath]).toEqual(activeContexts[0].projectPath);
    });

    it('loads clangd context from workspace state', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());
        mockFs.exists.mockResolvedValue(false);

        const solutionPath = mockSolutionManager!.getCsolution()!.solutionPath;
        stubWorkspaceState.update(clangDActiveContextKey, {
            [solutionPath]: activeContexts[1].projectPath,
        });

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();

        await waitTimeout();

        expect(mockConfigurationProvider.setConfigVariable).toHaveBeenCalledWith(
            CONFIG_CLANGD_ARGUMENTS,
            [expect.lowercaseEquals(compileCommandsDirFlag(activeContexts[1].projectPath))],
            CONFIG_CLANGD_EXTNAME,
            true,
        );

        const state = stubWorkspaceState.get<Record<string, string>>(clangDActiveContextKey);
        expect(state).toBeDefined();
        expect(solutionPath in state!).toBeTruthy();
        expect(state![solutionPath]).toEqual(activeContexts[1].projectPath);

        const diagnosticsSuppress = 'Diagnostics:\n  Suppress: [\'*\']';
        const expectedOutDir1 = mockSolutionManager.getCsolution()?.cbuildIdxFile?.cbuildFiles?.get(activeContexts[0].displayName)?.outDir;
        const expectedOutDir2 = mockSolutionManager.getCsolution()?.cbuildIdxFile?.cbuildFiles?.get(activeContexts[1].displayName)?.outDir;
        expect(mockFs.writeUtf8File).toHaveBeenCalledWith(
            expect.lowercaseEquals(path.join(expectedOutDir1!, '.clangd')),
            diagnosticsSuppress,
        );
        expect(mockFs.writeUtf8File).toHaveBeenCalledWith(
            expect.lowercaseEquals(path.join(expectedOutDir2!, '.clangd')),
            diagnosticsSuppress,
        );
    });

    it('set default clangd context if context in workspace state is invalid', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());

        const solutionPath = mockSolutionManager!.getCsolution()!.solutionPath;
        stubWorkspaceState.update(clangDActiveContextKey, {
            [solutionPath]: faker.system.filePath(),
        });

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();

        await waitTimeout();

        const state = stubWorkspaceState.get<Record<string, string>>(clangDActiveContextKey);
        expect(state).toBeDefined();
        expect(solutionPath in state!).toBeTruthy();
        expect(state![solutionPath]).toEqual(activeContexts[0].projectPath);
    });

    it('resets invalid workspace state', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());

        const solutionPath = mockSolutionManager!.getCsolution()!.solutionPath;
        stubWorkspaceState.update(clangDActiveContextKey, solutionPath);

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();

        await waitTimeout();

        const state = stubWorkspaceState.get<Record<string, string>>(clangDActiveContextKey);
        expect(state).toBeDefined();
        expect(solutionPath in state!).toBeTruthy();
    });

    it('does not generate a clangd file for each context when the context changes but the auto generate configuration is false', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(false);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
        await waitTimeout();

        expect(mockFs.writeUtf8File).not.toHaveBeenCalled();
    });

    it('generates language-specific clangd fragments when compile macros headers are available', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());
        const csolution = mockSolutionManager.getCsolution();
        csolution!.getContextDescriptors = jest.fn().mockReturnValue([activeContexts[0]]);
        mockFs.exists.mockResolvedValue(true);
        mockFs.readUtf8File.mockResolvedValue('If:\n  PathMatch: stale\nCompileFlags:\n  Add: [-DSTALE]\n');

        const outputDirectory = path.join(path.dirname(activeContexts[0].projectPath!), 'out');
        const compileMacrosCFile = path.join(outputDirectory, 'compile_macros_c.h');
        const compileMacrosCxxFile = path.join(outputDirectory, 'compile_macros_cxx.h');

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
        await waitTimeout();

        expect(mockFs.writeUtf8File).toHaveBeenCalledTimes(1);
        expect(mockFs.readUtf8File).not.toHaveBeenCalled();
        const [writtenPath, writtenContent] = mockFs.writeUtf8File.mock.calls[0];
        expect(writtenPath).toEqual(expect.lowercaseEquals(path.join(path.dirname(activeContexts[0].projectPath!), '.clangd')));
        const generatedFragments = yaml.parseAllDocuments(writtenContent)
            .map(document => document.toJS())
            .filter(fragment => fragment.If?.PathMatch?.startsWith('.*'));
        expect(writtenContent).not.toContain('stale');
        expect(writtenContent).not.toContain('-DSTALE');
        expect(generatedFragments).toHaveLength(2);
        expect(generatedFragments).toContainEqual(expect.objectContaining({
            If: { PathMatch: '.*\\.(c|C|h)$' },
            CompileFlags: expect.objectContaining({ Add: ['-include', expect.lowercaseEquals(compileMacrosCFile)] })
        }));
        expect(generatedFragments).toContainEqual(expect.objectContaining({
            If: { PathMatch: '.*\\.(cpp|c\\+\\+|C\\+\\+|cxx|cc|CC|hpp)$' },
            CompileFlags: expect.objectContaining({ Add: ['-include', expect.lowercaseEquals(compileMacrosCxxFile)] })
        }));
    });

    it.each([
        ['C', 'compile_macros_c.h', '.*\\.(c|C|h)$'],
        ['C++', 'compile_macros_cxx.h', '.*\\.(cpp|c\\+\\+|C\\+\\+|cxx|cc|CC|hpp)$'],
    ])('generates a clangd fragment for a %s-only project', async (_, availableFile, expectedPathMatch) => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());
        const csolution = mockSolutionManager.getCsolution();
        csolution!.getContextDescriptors = jest.fn().mockReturnValue([activeContexts[0]]);
        mockFs.exists.mockImplementation(async filePath => filePath.endsWith(availableFile));

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
        await waitTimeout();

        expect(mockFs.writeUtf8File).toHaveBeenCalledTimes(1);
        const [, writtenContent] = mockFs.writeUtf8File.mock.calls[0];
        const generatedFragments = yaml.parseAllDocuments(writtenContent)
            .map(document => document.toJS())
            .filter(fragment => fragment.If?.PathMatch?.startsWith('.*'));
        expect(generatedFragments).toEqual([
            expect.objectContaining({
                If: { PathMatch: expectedPathMatch },
                CompileFlags: expect.objectContaining({
                    Add: ['-include', expect.lowercaseEquals(path.join(path.dirname(activeContexts[0].projectPath!), 'out', availableFile))]
                })
            })
        ]);
    });

    it('does not generate compile macros fragments for CLANG', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());
        const csolution = mockSolutionManager.getCsolution();
        csolution!.getContextDescriptors = jest.fn().mockReturnValue([activeContexts[0]]);
        const cbuildFiles = csolution!.cbuildIdxFile!.cbuildFiles;
        const cbuild = cbuildFiles.get(activeContexts[0].displayName)!;
        cbuild.ensureTopItem('build').setValue('compiler', 'CLANG');
        mockFs.exists.mockResolvedValue(true);

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
        await waitTimeout();

        expect(mockFs.writeUtf8File).toHaveBeenCalled();
        for (const [, writtenContent] of mockFs.writeUtf8File.mock.calls) {
            expect(writtenContent).not.toContain('compile_macros');
            const parsedFragments = yaml.parseAllDocuments(writtenContent).map(document => document.toJS());
            expect(parsedFragments[0].CompileFlags.Remove).toBeUndefined();
        }
    });

    it('adds GCC Remove flags while preserving CompilationDatabase and compile macros Add fragments', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());
        const csolution = mockSolutionManager.getCsolution()!;
        csolution.getContextDescriptors = jest.fn().mockReturnValue([activeContexts[0]]);
        const cbuild = csolution.cbuildIdxFile.cbuildFiles.get(activeContexts[0].displayName)!;
        cbuild.ensureTopItem('build').setValue('compiler', 'GCC@13.3.1');
        mockFs.exists.mockImplementation(async filePath => filePath.endsWith('compile_macros_c.h'));

        const outputDirectory = path.join(path.dirname(activeContexts[0].projectPath!), 'out');
        const compileMacrosCFile = path.join(outputDirectory, 'compile_macros_c.h');

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
        await waitTimeout();

        expect(mockFs.writeUtf8File).toHaveBeenCalledTimes(1);
        const [writtenPath, writtenContent] = mockFs.writeUtf8File.mock.calls[0];
        expect(writtenPath).toEqual(expect.lowercaseEquals(path.join(path.dirname(activeContexts[0].projectPath!), '.clangd')));
        const fragments = yaml.parseAllDocuments(writtenContent).map(document => document.toJS());
        expect(fragments).toEqual([
            {
                CompileFlags: {
                    CompilationDatabase: outputDirectory,
                    Remove: ['-masm-syntax-unified', '-mapcs', '-mfpu=auto'],
                },
            },
            {
                If: { PathMatch: '.*\\.(c|C|h)$' },
                CompileFlags: {
                    Add: ['-include', expect.lowercaseEquals(compileMacrosCFile)],
                },
            },
        ]);
    });

    it('regenerates Remove flags when the compiler changes without changing the context', async () => {
        jest.useFakeTimers();
        try {
            const csolution = mockSolutionManager.getCsolution()!;
            csolution.getContextDescriptors = jest.fn().mockReturnValue([activeContexts[0]]);
            const cbuild = csolution.cbuildIdxFile.cbuildFiles.get(activeContexts[0].displayName)!;
            cbuild.ensureTopItem('build').setValue('compiler', 'GCC');
            mockFs.exists.mockResolvedValue(true);

            mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
            await jest.runAllTimersAsync();

            expect(mockFs.writeUtf8File).toHaveBeenCalledTimes(1);
            const [clangdPath, gccContent] = mockFs.writeUtf8File.mock.calls[0];
            expect(clangdPath).toEqual(expect.lowercaseEquals(path.join(path.dirname(activeContexts[0].projectPath!), '.clangd')));
            expect(yaml.parseAllDocuments(gccContent)[0].toJS().CompileFlags.Remove).toEqual([
                '-masm-syntax-unified', '-mapcs', '-mfpu=auto',
            ]);

            cbuild.ensureTopItem('build').setValue('compiler', 'AC6');
            mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
            await jest.runAllTimersAsync();

            expect(mockFs.writeUtf8File).toHaveBeenCalledTimes(2);
            const [updatedPath, ac6Content] = mockFs.writeUtf8File.mock.calls[1];
            expect(updatedPath).toBe(clangdPath);
            expect(yaml.parseAllDocuments(ac6Content)[0].toJS().CompileFlags.Remove).toEqual(['-ffp-mode=full']);
        } finally {
            jest.useRealTimers();
        }
    });

    it('adds AC6 Remove flags while preserving fallback Add defines and includes without altering compile_commands.json', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());
        const csolution = mockSolutionManager.getCsolution()!;
        csolution.getContextDescriptors = jest.fn().mockReturnValue([activeContexts[0]]);
        const cbuild = csolution.cbuildIdxFile.cbuildFiles.get(activeContexts[0].displayName)!;
        cbuild.ensureTopItem('build').setValue('compiler', 'AC6');
        mockFs.exists.mockImplementation(async filePath => filePath.endsWith('compile_commands.json'));

        const outputDirectory = path.join(path.dirname(activeContexts[0].projectPath!), 'out');

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
        await waitTimeout();

        expect(mockFs.writeUtf8File).toHaveBeenCalledTimes(1);
        const [writtenPath, writtenContent] = mockFs.writeUtf8File.mock.calls[0];
        expect(writtenPath).toEqual(expect.lowercaseEquals(path.join(path.dirname(activeContexts[0].projectPath!), '.clangd')));
        expect(writtenPath).not.toContain('compile_commands.json');
        const fragments = yaml.parseAllDocuments(writtenContent).map(document => document.toJS());
        expect(fragments).toEqual([
            {
                CompileFlags: {
                    CompilationDatabase: expect.lowercaseEquals(outputDirectory),
                    Add: [
                        '-D__ARMCC_VERSION=6210000',
                        '-D__ARMCOMPILER_VERSION=6210000',
                        '-I/fake/path/a',
                        '-I/fake/path/b',
                    ],
                    Remove: ['-ffp-mode=full'],
                },
            },
        ]);
    });

    it('resolves per-project compilers from csolution.yml and cproject.yml in a multi-toolchain solution', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());
        mockFs.exists.mockImplementation(async filePath => filePath.endsWith('compile_commands.json'));

        const csolution = mockSolutionManager.getCsolution()!;
        const csolutionYml = new CSolutionYamlFile(solutionPath);
        csolutionYml.compiler = 'GCC';
        const project2Yml = new CProjectYamlFile(activeContexts[1].projectPath);
        project2Yml.ensureTopItem().setValue('compiler', 'AC6');
        csolutionYml.projects.set(activeContexts[1].projectName, project2Yml);
        csolution.csolutionYml = csolutionYml;
        csolution.getCproject = jest.fn(name => csolutionYml.getProject(name));

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
        await waitTimeout();

        expect(mockFs.writeUtf8File).toHaveBeenCalledTimes(2);
        const writtenByDir = new Map(
            mockFs.writeUtf8File.mock.calls.map(([filePath, content]) => [
                path.dirname(filePath).toLowerCase(),
                yaml.parseAllDocuments(content).map(document => document.toJS()),
            ])
        );

        const project1Fragments = writtenByDir.get(path.dirname(activeContexts[0].projectPath!).toLowerCase())!;
        expect(project1Fragments).toEqual([
            {
                CompileFlags: {
                    CompilationDatabase: path.join(path.dirname(activeContexts[0].projectPath!), 'out'),
                    Add: [],
                    Remove: ['-masm-syntax-unified', '-mapcs', '-mfpu=auto'],
                },
            },
        ]);

        const project2Fragments = writtenByDir.get(path.dirname(activeContexts[1].projectPath!).toLowerCase())!;
        expect(project2Fragments).toEqual([
            {
                CompileFlags: {
                    CompilationDatabase: expect.lowercaseEquals(path.join(path.dirname(activeContexts[1].projectPath!), 'out')),
                    Add: [
                        '-D__ARMCC_VERSION=6210000',
                        '-D__ARMCOMPILER_VERSION=6210000',
                        '-I/fake/path/a',
                        '-I/fake/path/b',
                    ],
                    Remove: ['-ffp-mode=full'],
                },
            },
        ]);
    });

    it('omits Remove flags when compiler identity is unavailable or ambiguous across contexts in the same folder', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());
        mockFs.exists.mockResolvedValue(false);

        const sharedDir = path.join(rootPath, 'Shared');
        const ambiguousContexts: ContextDescriptor[] = [
            {
                displayName: 'ProjGcc.Debug+TargetType-1',
                targetType: 'TargetType-1',
                buildType: 'Debug',
                projectPath: path.join(sharedDir, 'ProjGcc.cproject.yml'),
                projectName: 'ProjGcc',
            },
            {
                displayName: 'ProjAc6.Debug+TargetType-1',
                targetType: 'TargetType-1',
                buildType: 'Debug',
                projectPath: path.join(sharedDir, 'ProjAc6.cproject.yml'),
                projectName: 'ProjAc6',
            },
            {
                displayName: 'ProjUnknown.Debug+TargetType-1',
                targetType: 'TargetType-1',
                buildType: 'Debug',
                projectPath: path.join(rootPath, 'Unknown', 'ProjUnknown.cproject.yml'),
                projectName: 'ProjUnknown',
            },
        ];

        const csolution = mockSolutionManager.getCsolution()!;
        csolution.getContextDescriptors = jest.fn().mockReturnValue(ambiguousContexts);
        csolution.getContextDescriptor = jest.fn().mockReturnValue(ambiguousContexts[0]);
        csolution.cbuildIdxFile.cbuildFiles.clear();

        const gccBuild = new CbuildFile(path.join(sharedDir, `${ambiguousContexts[0].displayName}.cbuild.yml`));
        gccBuild.ensureTopItem('build').setValue('compiler', 'GCC');
        gccBuild.ensureTopItem('build').createChild('output-dirs').setValue('outdir', 'out-gcc');
        csolution.cbuildIdxFile.cbuildFiles.set(ambiguousContexts[0].displayName, gccBuild);

        const ac6Build = new CbuildFile(path.join(sharedDir, `${ambiguousContexts[1].displayName}.cbuild.yml`));
        ac6Build.ensureTopItem('build').setValue('compiler', 'AC6');
        ac6Build.ensureTopItem('build').createChild('output-dirs').setValue('outdir', 'out-ac6');
        csolution.cbuildIdxFile.cbuildFiles.set(ambiguousContexts[1].displayName, ac6Build);

        const unknownBuild = new CbuildFile(path.join(rootPath, 'Unknown', `${ambiguousContexts[2].displayName}.cbuild.yml`));
        unknownBuild.ensureTopItem('build').createChild('output-dirs').setValue('outdir', 'out');
        csolution.cbuildIdxFile.cbuildFiles.set(ambiguousContexts[2].displayName, unknownBuild);

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
        await waitTimeout();

        expect(mockFs.writeUtf8File).toHaveBeenCalledTimes(3);
        for (const [, writtenContent] of mockFs.writeUtf8File.mock.calls) {
            const fragments = yaml.parseAllDocuments(writtenContent).map(document => document.toJS());
            for (const fragment of fragments) {
                expect(fragment.CompileFlags?.Remove).toBeUndefined();
            }
        }
    });

    it('writes diagnostics suppress .clangd in outDir when missing', async () => {
        const csolution = mockSolutionManager.getCsolution();
        const context = activeContexts[0];
        const outDir = csolution?.cbuildIdxFile?.cbuildFiles?.get(context.displayName)?.outDir;
        const expectedClangdPath = path.join(outDir!, '.clangd');

        mockFs.exists.mockResolvedValue(false);

        await (clangdManager as unknown as {
            setClangdConfigDiagnosticsSuppress: (contextDescriptor: ContextDescriptor) => Promise<void>;
        }).setClangdConfigDiagnosticsSuppress(context);

        expect(mockFs.exists).toHaveBeenCalledWith(expect.lowercaseEquals(expectedClangdPath));
        expect(mockFs.writeUtf8File).toHaveBeenCalledWith(expect.lowercaseEquals(expectedClangdPath), 'Diagnostics:\n  Suppress: [\'*\']');
    });

    it('returns out directory for the active clangd context', async () => {
        mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
        mockConfigurationProvider.setConfigVariable.mockReturnValue(Promise.resolve());

        mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
        await waitTimeout();

        const infoPath = await mockCommandsProvider.mockRunRegistered<string>(ClangdManager.getInfoPathCommandId);
        expect(path.normalize(infoPath)).toEqual(path.join(path.dirname(activeContexts[0].projectPath!), 'out'));
    });

    it('returns an empty string when no active clangd context exists', async () => {
        const infoPath = await mockCommandsProvider.mockRunRegistered<string>(ClangdManager.getInfoPathCommandId);
        expect(infoPath).toEqual('');
    });

    describe('getClangdContext and setClangdContext', () => {
        it('returns undefined when no context is set or generateClangSetup is off', async () => {
            await expect(clangdManager.getClangdContext()).resolves.toBeUndefined();

            mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
            mockConfigurationProvider.setConfigVariable.mockResolvedValue();
            mockSolutionManager.onUpdatedCompileCommandsEmitter.fire();
            await waitTimeout();

            await expect(clangdManager.getClangdContext()).resolves.toEqual({
                projectFile: path.resolve(activeContexts[0].projectPath!),
                context: activeContexts[0].displayName,
                compileCommandsDir: path.resolve(path.dirname(activeContexts[0].projectPath!), 'out'),
            });

            mockConfigurationProvider.getConfigVariable.mockReturnValue(false);
            await expect(clangdManager.getClangdContext()).resolves.toBeUndefined();
        });

        it('sets clangd context by project file, writes setup first, and awaits clangd.restart', async () => {
            mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
            const events: string[] = [];
            mockConfigurationProvider.setConfigVariable.mockImplementation(async () => { events.push('config'); });
            mockFs.writeUtf8File.mockImplementation(async filePath => {
                events.push(`write:${path.basename(path.dirname(filePath))}`);
            });
            let finishRestart!: () => void;
            mockCommandsProvider.executeCommandIfRegistered.mockImplementationOnce(() => new Promise<undefined>(resolve => {
                events.push('restart');
                finishRestart = () => resolve(undefined);
            }));

            let resolved = false;
            const pending = clangdManager.setClangdContext(path.relative(rootPath, activeContexts[1].projectPath!))
                .then(() => { resolved = true; });
            await waitTimeout();

            expect(events).toEqual(expect.arrayContaining(['config', 'write:Project1', 'write:Project2', 'restart']));
            expect(events.indexOf('restart')).toBe(events.length - 1);
            expect(resolved).toBe(false);
            expect(mockConfigurationProvider.setConfigVariable).toHaveBeenCalledTimes(1);
            expect(mockConfigurationProvider.setConfigVariable).toHaveBeenCalledWith(
                CONFIG_CLANGD_ARGUMENTS,
                [expect.lowercaseEquals(compileCommandsDirFlag(activeContexts[1].projectPath))],
                CONFIG_CLANGD_EXTNAME,
                true,
            );

            finishRestart();
            await pending;
            expect(resolved).toBe(true);
            await waitTimeout(TEST_DEBOUNCE_MILLIS * 5);
            expect(mockCommandsProvider.executeCommandIfRegistered).toHaveBeenCalledTimes(1);
            expect(mockCommandsProvider.executeCommandIfRegistered).toHaveBeenCalledWith('clangd.restart');
            await expect(clangdManager.getClangdContext()).resolves.toEqual({
                projectFile: path.resolve(activeContexts[1].projectPath!),
                context: activeContexts[1].displayName,
                compileCommandsDir: path.resolve(path.dirname(activeContexts[1].projectPath!), 'out'),
            });
        });

        it('rejects unknown project files, missing output directories, and disabled generateClangSetup', async () => {
            mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
            await expect(clangdManager.setClangdContext('Missing.cproject.yml')).rejects.toThrow('Unknown project file');

            mockConfigurationProvider.getConfigVariable.mockReturnValue(false);
            await expect(clangdManager.setClangdContext(activeContexts[0].projectPath!))
                .rejects.toThrow('Clangd setup generation is disabled');

            mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
            mockSolutionManager.getCsolution()!.cbuildIdxFile.cbuildFiles.clear();
            await expect(clangdManager.setClangdContext(activeContexts[0].projectPath!))
                .rejects.toThrow('Unknown project file');

            expect(mockFs.writeUtf8File).not.toHaveBeenCalled();
            expect(mockConfigurationProvider.setConfigVariable).not.toHaveBeenCalled();
            expect(mockCommandsProvider.executeCommandIfRegistered).not.toHaveBeenCalled();
        });

        it('propagates .clangd/flag failures and settings failures without persisting the failed selection', async () => {
            for (const cbuild of mockSolutionManager.getCsolution()!.cbuildIdxFile.cbuildFiles.values()) {
                cbuild.ensureTopItem('build').setValue('compiler', 'AC6');
            }
            mockFs.exists.mockImplementation(async filePath => filePath.endsWith('compile_commands.json'));
            mockFs.writeUtf8File.mockResolvedValue(undefined);
            mockCommandsProvider.executeCommandIfRegistered.mockResolvedValue(undefined);
            mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
            mockConfigurationProvider.setConfigVariable.mockResolvedValue();
            await clangdManager.setClangdContext(activeContexts[0].projectPath!);
            jest.clearAllMocks();
            mockConfigurationProvider.getConfigVariable.mockReturnValue(true);
            const setContextSpy = jest.spyOn(commands, 'executeCommand');

            const expectedInitial = {
                projectFile: path.resolve(activeContexts[0].projectPath!),
                context: activeContexts[0].displayName,
                compileCommandsDir: path.resolve(path.dirname(activeContexts[0].projectPath!), 'out'),
            };

            mockArmclangDefineGetter.getClangdDefineFlags.mockImplementationOnce(async () => [])
                .mockRejectedValueOnce(new Error('define query failed'));
            await expect(clangdManager.setClangdContext(activeContexts[1].projectPath!))
                .rejects.toThrow('define query failed');
            expect(mockConfigurationProvider.setConfigVariable).not.toHaveBeenCalled();
            expect(mockCommandsProvider.executeCommandIfRegistered).not.toHaveBeenCalled();
            expect(setContextSpy).not.toHaveBeenCalled();
            await expect(clangdManager.getClangdContext()).resolves.toEqual(expectedInitial);
            expect(stubWorkspaceState.get<Record<string, string>>(clangDActiveContextKey)?.[solutionPath])
                .toEqual(activeContexts[0].projectPath);

            mockFs.writeUtf8File.mockImplementation(async filePath => {
                if (filePath.includes('Project2')) {
                    throw new Error('disk full');
                }
            });
            await expect(clangdManager.setClangdContext(activeContexts[1].projectPath!))
                .rejects.toThrow('disk full');
            mockFs.writeUtf8File.mockResolvedValue(undefined);
            expect(mockConfigurationProvider.setConfigVariable).not.toHaveBeenCalled();
            expect(mockCommandsProvider.executeCommandIfRegistered).not.toHaveBeenCalled();
            expect(setContextSpy).not.toHaveBeenCalled();
            await expect(clangdManager.getClangdContext()).resolves.toEqual(expectedInitial);

            mockConfigurationProvider.setConfigVariable.mockRejectedValueOnce(new Error('settings read-only'));
            await expect(clangdManager.setClangdContext(activeContexts[1].projectPath!))
                .rejects.toThrow('settings read-only');
            expect(mockCommandsProvider.executeCommandIfRegistered).not.toHaveBeenCalled();
            expect(setContextSpy).not.toHaveBeenCalled();
            await expect(clangdManager.getClangdContext()).resolves.toEqual(expectedInitial);
            expect(stubWorkspaceState.get<Record<string, string>>(clangDActiveContextKey)?.[solutionPath])
                .toEqual(activeContexts[0].projectPath);

            // Sibling Project1 failure does not block selecting valid Project2.
            mockArmclangDefineGetter.getClangdDefineFlags.mockRejectedValueOnce(new Error('sibling failed'));
            await expect(clangdManager.setClangdContext(activeContexts[1].projectPath!)).resolves.toBeUndefined();
            await expect(clangdManager.getClangdContext()).resolves.toMatchObject({ context: activeContexts[1].displayName });
        });
    });

});
