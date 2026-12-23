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

import path from 'path';
import fs from 'fs';
import { OpenCommand } from './open-command';
import { COutlineItem } from '../tree-structure/solution-outline-item';
import { IOpenFileExternal } from '../../../open-file-external-if';
import { openFileExternalFactory } from '../../../open-file-external.factories';
import { extensionContextFactory } from '../../../vscode-api/extension-context.factories';
import { commandsProviderFactory, MockCommandsProvider } from '../../../vscode-api/commands-provider.factories';
import { activeSolutionLoadStateFactory, solutionManagerFactory } from '../../../solutions/solution-manager.factories';
import { Uri } from 'vscode';
import * as vscode from 'vscode';
import type { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import type { CSolution } from '../../../solutions/csolution';
import { README_FILE_PATH } from '../../../manifest';
import { faker } from '@faker-js/faker';
import { ConfigWizardAnnotationChecker } from '../../../utils/config-wizard-checker';
import { TestDataHandler } from '../../../__test__/test-data';

describe('OpenCommand', () => {
    let commandsProvider: MockCommandsProvider;
    const mockOpenFileExternal: IOpenFileExternal = openFileExternalFactory();
    let mockAnnotationChecker: ConfigWizardAnnotationChecker;
    let testFolder: string;
    let testFile: string;
    const testData = new TestDataHandler();

    beforeEach(async () => {
        commandsProvider = commandsProviderFactory();
        mockAnnotationChecker = {
            hasAnnotations: jest.fn().mockResolvedValue(false),
        };
        testFolder = testData.tmpDir;
        testFile = `${testFolder}/jtest.txt`;
        fs.writeFileSync(testFile, 'test content');
    });

    afterEach(() => {
        jest.restoreAllMocks();
        testData.rmTmpDir();
    });

    it.each(['existing', 'missing', 'unset'] as const)('opens the local document only when its path exists: %s', async state => {
        const open = jest.spyOn(mockOpenFileExternal, 'openFile');
        open.mockClear();
        const solutionManager = solutionManagerFactory();
        const name = 'https://developer.arm.com/documentation/ddi0439/b';
        const doc = solutionManager.getDocManager().file.ensureDoc(name, 'arm-docs', 'common');
        doc.path = state === 'existing' ? testFile : state === 'missing' ? path.join(testFolder, 'missing.pdf') : undefined;
        const command = new OpenCommand(solutionManager, commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await command.activate(extensionContextFactory());
        const item = new COutlineItem('book');
        item.setAttribute('docName', name);
        item.setAttribute('docPath', 'stale-outline-path.pdf');
        item.setAttribute('docParentId', 'arm-docs');
        item.setAttribute('docParentTag', 'common');
        await commandsProvider.mockRunRegistered(OpenCommand.openDocCommandId, item);

        expect(open).toHaveBeenCalledWith(state === 'existing' ? testFile : name);
    });

    it('does not open the original file if the user copy is missing', async () => {
        const open = jest.spyOn(mockOpenFileExternal, 'openFile').mockClear();
        const manager = solutionManagerFactory();
        const doc = manager.getDocManager().file.ensureDoc(testFile, 'Vendor::Board', 'board');
        doc.mode = 'user';
        doc.path = path.join(testFolder, 'missing.pdf');
        const item = new COutlineItem('book');
        item.setAttribute('docName', doc.name);
        item.setAttribute('docParentId', doc.parentId);
        item.setAttribute('docParentTag', doc.parentTag);
        await new OpenCommand(manager, commandsProvider, mockOpenFileExternal, mockAnnotationChecker).activate(extensionContextFactory());
        await commandsProvider.mockRunRegistered(OpenCommand.openDocCommandId, item);
        expect(open).not.toHaveBeenCalled();
    });

    it('previews the active solution’s managed Markdown copy', async () => {
        const solutionManager = solutionManagerFactory();
        const manager = solutionManager.getDocManager();
        const solutionPath = path.join(testFolder, 'Example.csolution.yml');
        const source = path.join(testFolder, 'notes.md');
        fs.writeFileSync(source, '# Solution notes');
        await manager.setActiveSolution(solutionPath);
        const doc = await manager.addDocument({ solution: 'active' }, source);
        const item = new COutlineItem('book');
        item.setAttribute('docName', doc.name);
        item.setAttribute('docParentId', doc.parentId);
        item.setAttribute('docParentTag', doc.parentTag);
        item.setAttribute('docSolutionPath', solutionPath);
        await new OpenCommand(solutionManager, commandsProvider, mockOpenFileExternal, mockAnnotationChecker).activate(extensionContextFactory());

        await commandsProvider.mockRunRegistered(OpenCommand.openDocCommandId, item);
        expect(commandsProvider.executeCommand).toHaveBeenLastCalledWith('markdown.showPreview', Uri.file(doc.path!));

        await manager.setActiveSolution(path.join(testFolder, 'Other.csolution.yml'));
        commandsProvider.executeCommand.mockClear();
        await commandsProvider.mockRunRegistered(OpenCommand.openDocCommandId, item);
        expect(commandsProvider.executeCommand).not.toHaveBeenCalled();
        manager.dispose();
    });

    it('falls back to the document name when its inventory entry is unavailable', async () => {
        const open = jest.spyOn(mockOpenFileExternal, 'openFile');
        open.mockClear();
        const command = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await command.activate(extensionContextFactory());
        const item = new COutlineItem('book');
        const name = 'https://example.com/manual.pdf';
        item.setAttribute('docName', name);
        item.setAttribute('docPath', path.join(testFolder, 'missing.pdf'));

        await commandsProvider.mockRunRegistered(OpenCommand.openDocCommandId, item);

        expect(open).toHaveBeenCalledWith(name);
    });

    it('registers the command on activation', async () => {
        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);

        await openCommand.activate(extensionContextFactory());

        const expectedCommands = [OpenCommand.openSolutionCommandId, OpenCommand.openProjectCommandId, OpenCommand.openPrjConfCommandId,
            OpenCommand.openPrjCmakeCommandId,
            OpenCommand.openLayerCommandId, OpenCommand.openLinkerCommandId, OpenCommand.openDocCommandId, OpenCommand.openSourceSmartCommandId, OpenCommand.openHelpCommandId,
            OpenCommand.openZephyrTerminalCommandId, OpenCommand.openCMakeTerminalCommandId, OpenCommand.showWhatsNewCommandId];

        expect(commandsProvider.registerCommand).toHaveBeenCalledTimes(expectedCommands.length);
        expectedCommands.forEach(commandId => {
            expect(commandsProvider.registerCommand).toHaveBeenCalledWith(commandId, expect.any(Function), expect.anything());
        });
    });

    it.each([undefined, '1.21.9', 'invalid', '1.22.0', '1.23.0'])('checks Keil Studio Pack version %s for What\'s New', async version => {
        jest.mocked(vscode.extensions.getExtension).mockReturnValue(version === undefined ? undefined : { packageJSON: { version } } as vscode.Extension<void>);
        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal);
        await openCommand.activate(extensionContextFactory());
        await commandsProvider.mockRunRegistered(OpenCommand.showWhatsNewCommandId);
        expect(commandsProvider.executeCommand).toHaveBeenCalledWith(
            'setContext', 'cmsis-csolution.whatsNewAvailable', version === '1.22.0' || version === '1.23.0');
        if (version === '1.22.0' || version === '1.23.0') {
            expect(commandsProvider.executeCommand).toHaveBeenCalledWith('keil-studio.showWhatsNew');
        } else {
            expect(commandsProvider.executeCommand).not.toHaveBeenCalledWith('keil-studio.showWhatsNew');
            expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("What's New requires Keil Studio Pack version 1.22.0 or later.");
        }
    });

    it('opens the active csolution in text mode through the shared editor command', async () => {
        const solutionPath = path.join('a', 'path', 'to', 'my-solution.csolution.yml');
        const mockSolutionManager = solutionManagerFactory({
            loadState: activeSolutionLoadStateFactory({ solutionPath: solutionPath }),
        });
        const openCommand = new OpenCommand(mockSolutionManager, commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());

        await commandsProvider.mockRunRegistered(OpenCommand.openSolutionCommandId, solutionPath);

        expect(commandsProvider.executeCommand).toHaveBeenCalledWith(
            'cmsis-csolution.openManageSolutionTextEditor', Uri.file(solutionPath), vscode.ViewColumn.Active,
        );
    });

    it('does not open a solution when none is active', async () => {
        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());
        commandsProvider.executeCommand.mockClear();

        await commandsProvider.mockRunRegistered(OpenCommand.openSolutionCommandId);

        expect(commandsProvider.executeCommand).not.toHaveBeenCalled();
    });

    it('opens and shows the cproject file from the path', async () => {
        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());
        const TEST_PROJECT_PATH = path.join('some', 'path', 'to', 'Test.cproject.yml');

        const fileItem = new COutlineItem('file');
        fileItem.setAttribute('label', 'label');
        fileItem.setAttribute('resourcePath', TEST_PROJECT_PATH);
        fileItem.addFeature('projectFile');

        await commandsProvider.mockRunRegistered(OpenCommand.openProjectCommandId, fileItem);

        expect(commandsProvider.executeCommand).toHaveBeenCalledWith('vscode.open', Uri.file(TEST_PROJECT_PATH), { viewColumn: vscode.ViewColumn.Active });
    });

    it('opens and shows the clayer file from the path', async () => {
        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());
        const TEST_LAYER_PATH = path.join('some', 'path', 'to', 'Test.clayer.yml');

        const layerFile = new COutlineItem('file');
        layerFile.setAttribute('label', 'label');
        layerFile.setAttribute('resourcePath', TEST_LAYER_PATH);
        layerFile.addFeature('layerFile');

        await commandsProvider.mockRunRegistered(OpenCommand.openLayerCommandId, layerFile);

        expect(commandsProvider.executeCommand).toHaveBeenCalledWith('vscode.open', Uri.file(TEST_LAYER_PATH), { viewColumn: vscode.ViewColumn.Active });
    });

    it('opens and shows the linker map file from the path', async () => {
        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());
        const TEST_LINKER_PATH = path.join('some', 'path', 'to', 'myFile.axf.map');

        const linkerMapFile = new COutlineItem('file');
        linkerMapFile.setAttribute('label', 'label');
        linkerMapFile.setAttribute('resourcePath', TEST_LINKER_PATH);
        linkerMapFile.addFeature('linkerMapFile');

        await commandsProvider.mockRunRegistered(OpenCommand.openLinkerCommandId, linkerMapFile);

        expect(commandsProvider.executeCommand).toHaveBeenCalledWith('vscode.open', Uri.file(TEST_LINKER_PATH), { viewColumn: vscode.ViewColumn.Active });
    });

    it('opens and shows the prj.conf file for West project', async () => {
        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());
        const TEST_PRJ_CONF_PATH = path.join('some', 'path', 'to', 'zephyr-app', 'prj.conf');

        const prjConfFile = new COutlineItem('project');
        prjConfFile.setAttribute('label', 'core0.Debug+CM0');
        prjConfFile.setAttribute('prjConfPath', TEST_PRJ_CONF_PATH);
        prjConfFile.setAttribute('resourcePath', path.join('some', 'path', 'core0.cproject-west.yml'));

        await commandsProvider.mockRunRegistered(OpenCommand.openPrjConfCommandId, prjConfFile);

        expect(commandsProvider.executeCommand).toHaveBeenCalledWith('vscode.open', Uri.file(TEST_PRJ_CONF_PATH), { viewColumn: vscode.ViewColumn.Active });
    });

    it('opens and shows the CMakeLists.txt file for a CMake project', async () => {
        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());
        const cmakeListsPath = path.join('some', 'path', 'to', 'cmake-app', 'CMakeLists.txt');

        const cmakeProject = new COutlineItem('project');
        cmakeProject.setAttribute('label', 'firmware.Debug+Native');
        cmakeProject.setAttribute('prjCmakePath', cmakeListsPath);
        cmakeProject.setAttribute('resourcePath', path.join('some', 'path', 'firmware.cproject-cmake.yml'));

        await commandsProvider.mockRunRegistered(OpenCommand.openPrjCmakeCommandId, cmakeProject);

        expect(commandsProvider.executeCommand).toHaveBeenCalledWith('vscode.open', Uri.file(cmakeListsPath), { viewColumn: vscode.ViewColumn.Active });
    });

    it('opens and shows a doc file from the path', async () => {
        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());

        const fileItem = new COutlineItem('file');
        fileItem.setAttribute('label', 'label');
        fileItem.setAttribute('docPath', testFile);
        fileItem.addFeature('docFile');

        jest.spyOn(mockOpenFileExternal, 'openFile');
        await commandsProvider.mockRunRegistered(OpenCommand.openDocCommandId, fileItem);

        expect(mockOpenFileExternal.openFile).toHaveBeenCalledWith(testFile);
    });

    describe('opens the readme file when the help command is invoked', () => {

        it('because Keil Studio Pack is not installed', async () => {
            const existsSyncSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(false);

            const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal);
            await openCommand.activate(extensionContextFactory());

            jest.spyOn(mockOpenFileExternal, 'openFile');

            await commandsProvider.mockRunRegistered(OpenCommand.openHelpCommandId);

            expect(existsSyncSpy).not.toHaveBeenCalled();
            expect(mockOpenFileExternal.openFile).not.toHaveBeenCalled();
            expect(commandsProvider.executeCommand).toHaveBeenCalledWith('markdown.showPreview', Uri.file(README_FILE_PATH));
        });

        it('because the help file is missing', async () => {
            const extensionPath = faker.system.directoryPath();
            jest.spyOn(vscode.extensions, 'getExtension').mockReturnValue({ extensionPath } as unknown as vscode.Extension<void>);
            const existsSyncSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(false);

            const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal);
            await openCommand.activate(extensionContextFactory());

            jest.spyOn(mockOpenFileExternal, 'openFile');

            await commandsProvider.mockRunRegistered(OpenCommand.openHelpCommandId);

            expect(existsSyncSpy).toHaveBeenCalledWith(path.join(extensionPath, 'guide'));
            expect(mockOpenFileExternal.openFile).not.toHaveBeenCalled();
            expect(commandsProvider.executeCommand).toHaveBeenCalledWith('markdown.showPreview', Uri.file(README_FILE_PATH));
        });

        it('because section includes non-sibling path', async () => {
            const extensionPath = faker.system.directoryPath();
            jest.spyOn(vscode.extensions, 'getExtension').mockReturnValue({ extensionPath } as unknown as vscode.Extension<void>);
            jest.spyOn(fs, 'existsSync').mockReturnValue(true);

            const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal);
            await openCommand.activate(extensionContextFactory());

            jest.spyOn(mockOpenFileExternal, 'openFile');

            await commandsProvider.mockRunRegistered(OpenCommand.openHelpCommandId, '../some/other/path');

            expect(mockOpenFileExternal.openFile).not.toHaveBeenCalled();
            expect(commandsProvider.executeCommand).toHaveBeenCalledWith('markdown.showPreview', Uri.file(README_FILE_PATH));
        });

    });

    it('opens the Keil Studio guide when the help command is invoked', async () => {
        const extensionPath = faker.system.directoryPath();
        jest.spyOn(vscode.extensions, 'getExtension').mockReturnValue({ extensionPath } as unknown as vscode.Extension<void>);
        jest.spyOn(fs, 'existsSync').mockReturnValue(true);

        const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());

        jest.spyOn(mockOpenFileExternal, 'openFile');

        await commandsProvider.mockRunRegistered(OpenCommand.openHelpCommandId);

        expect(mockOpenFileExternal.openFile).toHaveBeenCalledWith(path.join(extensionPath, 'guide', 'index.html'));
    });

    it('opens zephyr terminal for matching context', async () => {
        const mockTerminal = { show: jest.fn() } as unknown as vscode.Terminal;
        const createTerminalSpy = jest.spyOn(vscode.window, 'createTerminal').mockReturnValue(mockTerminal);
        const mockCbuildMap = new Map<string, CTreeItem>([
            [path.join('build', 'core0.Debug.cbuild.yml'), new COutlineItem('file')],
        ]);
        const mockSolutionManager = solutionManagerFactory();
        jest.spyOn(mockSolutionManager, 'getCsolution').mockReturnValue({ cbuildYmlRoot: mockCbuildMap } as Partial<CSolution> as CSolution);

        const openCommand = new OpenCommand(mockSolutionManager, commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());

        const node = new COutlineItem('project');
        node.setAttribute('label', 'core0.Debug');

        await commandsProvider.mockRunRegistered(OpenCommand.openZephyrTerminalCommandId, node);

        expect(createTerminalSpy).toHaveBeenCalledWith({
            name: 'Zephyr core0',
            cwd: path.join('build'),
        });
        expect(mockTerminal.show).toHaveBeenCalled();
    });

    it('opens CMake terminal for matching context', async () => {
        const mockTerminal = { show: jest.fn() } as unknown as vscode.Terminal;
        const createTerminalSpy = jest.spyOn(vscode.window, 'createTerminal').mockReturnValue(mockTerminal);
        const mockCbuildMap = new Map<string, CTreeItem>([
            [path.join('other-build', 'other.Debug+Native.cbuild.yml'), new COutlineItem('file')],
            [path.join('build', 'firmware.Debug+Native.cbuild.yml'), new COutlineItem('file')],
        ]);
        const mockSolutionManager = solutionManagerFactory();
        jest.spyOn(mockSolutionManager, 'getCsolution').mockReturnValue({ cbuildYmlRoot: mockCbuildMap } as Partial<CSolution> as CSolution);

        const openCommand = new OpenCommand(mockSolutionManager, commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
        await openCommand.activate(extensionContextFactory());

        const node = new COutlineItem('project');
        node.setAttribute('label', 'firmware.Debug+Native');

        await commandsProvider.mockRunRegistered(OpenCommand.openCMakeTerminalCommandId, node);

        expect(createTerminalSpy).toHaveBeenCalledWith({
            name: 'CMake firmware',
            cwd: path.join('build'),
        });
        expect(mockTerminal.show).toHaveBeenCalled();
    });

    describe('openSourceFileSmart', () => {
        describe('annotation-driven routing', () => {
            it('opens file in configuration wizard when annotations are found', async () => {
                const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
                await openCommand.activate(extensionContextFactory());
                (mockAnnotationChecker.hasAnnotations as jest.Mock).mockResolvedValue(true);

                const uri = Uri.file(path.join(testFolder, 'config.h'));
                await commandsProvider.mockRunRegistered(OpenCommand.openSourceSmartCommandId, uri);

                const lastCall = commandsProvider.executeCommand.mock.lastCall;
                expect(lastCall?.[0]).toBe('vscode.openWith');
                expect((lastCall?.[1] as Uri).fsPath).toBe(uri.fsPath);
                expect(lastCall?.[2]).toBe('cmsis-csolution.configWizard');
            });

            it('opens file in text editor when annotations are missing', async () => {
                const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
                await openCommand.activate(extensionContextFactory());
                (mockAnnotationChecker.hasAnnotations as jest.Mock).mockResolvedValue(false);

                const uri = Uri.file(path.join(testFolder, 'config.h'));
                await commandsProvider.mockRunRegistered(OpenCommand.openSourceSmartCommandId, uri);

                const lastCall = commandsProvider.executeCommand.mock.lastCall;
                expect(lastCall?.[0]).toBe('vscode.open');
                expect((lastCall?.[1] as Uri).fsPath).toBe(uri.fsPath);
                expect(lastCall?.[2]).toEqual({ viewColumn: vscode.ViewColumn.Active });
            });

            it('falls back to text editor when annotation detection fails', async () => {
                const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
                await openCommand.activate(extensionContextFactory());
                (mockAnnotationChecker.hasAnnotations as jest.Mock).mockRejectedValue(new Error('parse failure'));

                const uri = Uri.file(path.join(testFolder, 'config.h'));
                await commandsProvider.mockRunRegistered(OpenCommand.openSourceSmartCommandId, uri);

                const lastCall = commandsProvider.executeCommand.mock.lastCall;
                expect(lastCall?.[0]).toBe('vscode.open');
                expect((lastCall?.[1] as Uri).fsPath).toBe(uri.fsPath);
                expect(lastCall?.[2]).toEqual({ viewColumn: vscode.ViewColumn.Active });
            });
        });

        describe('file type handling', () => {
            it('does not check annotations for unsupported file extensions', async () => {
                const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
                await openCommand.activate(extensionContextFactory());

                const uri = Uri.file(path.join(testFolder, 'build.txt'));
                await commandsProvider.mockRunRegistered(OpenCommand.openSourceSmartCommandId, uri);

                expect(mockAnnotationChecker.hasAnnotations).not.toHaveBeenCalled();
                const lastCall = commandsProvider.executeCommand.mock.lastCall;
                expect(lastCall?.[0]).toBe('vscode.open');
                expect((lastCall?.[1] as Uri).fsPath).toBe(uri.fsPath);
                expect(lastCall?.[2]).toEqual({ viewColumn: vscode.ViewColumn.Active });
            });

            it.each([
                'config.h',
                'source.c',
                'source.cpp',
                'settings.dbgconf',
                'startup.s',
                'startup.S',
                'scatter.sct',
            ])('opens candidate extension %s in configuration wizard when annotations exist', async fileName => {
                const openCommand = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
                await openCommand.activate(extensionContextFactory());
                (mockAnnotationChecker.hasAnnotations as jest.Mock).mockResolvedValue(true);

                const uri = Uri.file(path.join(testFolder, fileName));
                await commandsProvider.mockRunRegistered(OpenCommand.openSourceSmartCommandId, uri);

                expect(mockAnnotationChecker.hasAnnotations).toHaveBeenCalledWith(uri.fsPath);
                const lastCall = commandsProvider.executeCommand.mock.lastCall;
                expect(lastCall?.[0]).toBe('vscode.openWith');
                expect((lastCall?.[1] as Uri).fsPath).toBe(uri.fsPath);
                expect(lastCall?.[2]).toBe('cmsis-csolution.configWizard');
            });
        });
    });

    describe('resolveSourceFileCommand', () => {
        it.each([false, true])('resolves annotations=%s without executing a command', async annotated => {
            jest.mocked(mockAnnotationChecker.hasAnnotations).mockResolvedValue(annotated);
            const opener = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
            const uri = Uri.file(path.join(testFolder, 'config.h'));
            const command = await opener.resolveSourceFileCommand(uri);
            expect(command).toEqual(annotated
                ? { command: OpenCommand.openSourceSmartCommandId, title: 'Open', arguments: [uri] }
                : { command: 'vscode.open', title: 'Open', arguments: [uri, { viewColumn: vscode.ViewColumn.Active }] });
            expect(commandsProvider.executeCommand).not.toHaveBeenCalled();
        });

        it('reuses the candidate extension filter without scanning unsupported files', async () => {
            const opener = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
            for (const extension of ['h', 'C', 'cpp', 'dbgconf', 'S', 'sct']) {
                expect(opener.isConfigWizardCandidate(`config.${extension}`)).toBe(true);
            }
            expect(opener.isConfigWizardCandidate('notes.txt')).toBe(false);
            expect((await opener.resolveSourceFileCommand(Uri.file('notes.txt'))).command).toBe('vscode.open');
            expect(mockAnnotationChecker.hasAnnotations).not.toHaveBeenCalled();
        });

        it('keeps detection failures on the smart path, whose existing execution falls back to text', async () => {
            jest.mocked(mockAnnotationChecker.hasAnnotations).mockRejectedValue(new Error('temporarily unreadable'));
            const opener = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, mockAnnotationChecker);
            const uri = Uri.file(path.join(testFolder, 'config.h'));
            expect((await opener.resolveSourceFileCommand(uri)).command).toBe(OpenCommand.openSourceSmartCommandId);
            await opener.activate(extensionContextFactory());
            await commandsProvider.mockRunRegistered(OpenCommand.openSourceSmartCommandId, uri);
            expect(commandsProvider.executeCommand).toHaveBeenLastCalledWith('vscode.open', expect.objectContaining({ fsPath: uri.fsPath }), { viewColumn: vscode.ViewColumn.Active });
        });

        it('reads the current shared column after asynchronous annotation detection', async () => {
            let column = vscode.ViewColumn.Active;
            const opener = new OpenCommand(solutionManagerFactory(), commandsProvider, mockOpenFileExternal, {
                hasAnnotations: async () => { column = vscode.ViewColumn.Two; return false; },
            }, { getTargetViewColumn: () => column, rememberTargetViewColumn: jest.fn() });
            expect((await opener.resolveSourceFileCommand(Uri.file('config.h'))).arguments?.[1]).toEqual({ viewColumn: vscode.ViewColumn.Two });
        });
    });
});
