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

import type { EnvironmentManagerApiV1, EnvironmentManagerExtension } from '@arm-software/vscode-environment-manager';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { ExtensionContext, RelativePattern, window, workspace } from 'vscode';
import { CsolutionExtension } from '../../api/csolution';
import { CsolutionExtensionImpl } from '../api/csolution-extension';
import { DataManager } from '../data-manager/data-manager';
import { CsolutionDataSource, SolarDataSource } from '../data-manager/data-source';
import { DocManager } from '../doc-manager/doc-manager';
import * as manifest from '../manifest';
import { OpenFileExternal } from '../open-file-external';
import { PackInstallCommands } from '../packs/pack-install-commands';
import { SolarSearchClientImpl } from '../solar-search/solar-search-client';
import { ActiveSolutionTrackerImpl } from '../solutions/active-solution-tracker';
import { BinaryFileLocator } from '../solutions/binary-file-locator';
import { ClangdManager } from '../solutions/clangd-manager';
import { CmsisToolboxManagerImpl } from '../solutions/cmsis-toolbox';
import { getCreateSolutionFromDataManager } from '../solutions/create-solution-from-data-manager';
import { DebugHardwareCommands } from '../solutions/hardware/debug-hardware-commands';
import { TargetPackCommandImpl } from '../solutions/hardware/target-pack-command';
import { ArmclangDefineGetter } from '../solutions/intellisense/armclang-define-getter';
import { CompileCommandsGenerator } from '../solutions/intellisense/compile-commands-generator';
import { CompileCommandsParser } from '../solutions/intellisense/compile-commands-parser';
import { SolutionLanguageFeaturesProvider } from '../solutions/language-features/solution-language-features-provider';
import { ConvertMdkToCsolutionCommand } from '../solutions/mdk-conversion/convert-mdk-command';
import { SolutionCreatorImp } from '../solutions/solution-creator';
import { SolutionInitialiserImp } from '../solutions/solution-initialiser';
import { SolutionManagerImpl } from '../solutions/solution-manager';
import { ToolsEnvironment } from '../solutions/tools-environment';
import { SolutionRootsWatcher } from '../solutions/solution-roots-watcher';
import { StatusBar } from '../status-bar';
import { BuildCommand } from '../tasks/build/build-command';
import { BuildTaskDefinitionBuilderImpl } from '../tasks/build/build-task-definition-builder';
import { BuildTaskProviderImpl } from '../tasks/build/build-task-provider';
import { PyocdTaskProvider } from '../debug/pyocd-task-provider';
import { BuildRunner } from '../tasks/build/build-runner';
import { getHandleBuildEnoent } from '../tasks/build/handle-enoent';
import { GeneratorCommand } from '../tasks/generator/generator-command';
import { initUtils } from '../util';
import { getConfigureVcpkgForSolution } from '../vcpkg/configure-vcpkg';
import { VcpkgManager } from '../vcpkg/vcpkg-manager';
import { ConfWizWebview } from '../views/config-wizard/confwiz-webview-main';
import { CreateSolutionWebviewMain } from '../views/create-solutions/create-solution-webview-main';
import { ManageLayersWebviewMain } from '../views/manage-layers/manage-layers-webview-main';
import { AddToGroupCommand } from '../views/solution-outline/commands/add-to-group-command';
import { DeleteCommand } from '../views/solution-outline/commands/delete-command';
import { EditCommand } from '../views/solution-outline/commands/edit-command';
import { OpenCommand } from '../views/solution-outline/commands/open-command';
import { DocumentCommand } from '../views/solution-outline/commands/document-command';
import { FindCommand } from '../views/solution-outline/commands/find-command';
import { MergeCommand } from '../views/solution-outline/commands/merge-command';
import { MergeSessionCoordinatorImpl } from '../views/solution-outline/commands/merge-session-coordinator';
import { SearchSolutionSourcesCommand } from '../views/solution-outline/commands/search-solution-sources-command';
import { SolutionOutlineView } from '../views/solution-outline/solution-outline';
import { TreeViewFileDecorationProvider } from '../views/solution-outline/treeview-decoration-provider';
import { TreeViewProviderImpl } from '../views/solution-outline/treeview-provider';
import { commandsProvider } from '../vscode-api/commands-provider';
import { ConfigurationProviderImpl } from '../vscode-api/configuration-provider';
import { ExtensionApiProviderImpl } from '../vscode-api/extension-api-provider';
import { FileDecorationProviderManagerImpl } from '../vscode-api/file-decoration-provider-manager';
import { fileWatcherProvider } from '../vscode-api/file-watcher-provider';
import { GlobalStateImpl } from '../vscode-api/global-state';
import { messageProvider } from '../vscode-api/message-provider';
import { OutputChannelProviderImpl } from '../vscode-api/output-channel-provider';
import { ProcessManagerImpl } from '../vscode-api/runner/process-manager';
import { ThemeProviderImpl } from '../vscode-api/theme-provider';
import { workspaceFoldersProvider } from '../vscode-api/workspace-folders-provider';
import { workspaceFsProvider } from '../vscode-api/workspace-fs-provider';
import { ProtocolHandler } from './protocol-handler';
import { CopyHeaderCommand } from '../views/solution-outline/commands/copy-header-command';
import { CmsisCommands } from '../tasks/commands/cmsis-commands';
import { DebugLaunchProvider } from '../debug/debug-launch-provider';
import { CsolutionService } from '../json-rpc/csolution-rpc-client';
import { BuildStopCommand } from '../tasks/build/build-stop-command';
import { ComponentsPacksWebviewMain } from '../views/manage-components-packs/components-packs-webview-main';
import { SolutionConverterImpl } from '../solutions/solution-converter';
import { SolutionProblemsImpl } from '../solutions/solution-problems';
import { EnvironmentVariablesSettingsCommand } from '../solutions/env-var-settings-command';
import { EnvironmentManager } from './env-manager';
import { ExtensionApiWrapper } from '../vscode-api/extension-api-wrapper';
import { SerialMonitorApi, Version } from '@microsoft/vscode-serial-monitor-api';
import { SolutionEventHub } from '../solutions/solution-event-hub';
import { SolutionRpcData } from '../solutions/solution-rpc-data';
import { ManageSolutionCustomEditorProvider, registerManageSolutionCommand } from '../views/manage-solution/manage-solution-custom-editor';
import { FileOpenGroupOrchestratorImpl } from '../views/file-open-group-orchestrator';
import { OpenArmExamplesCommand } from '../views/solution-outline/commands/open-arm-examples-command';
import { TextFile } from '@open-cmsis-pack/cmsis-common/text-file';
import * as vscodeUtils from '../utils/vscode-utils';
import { registerDebugAdapterPreview } from '../views/debug-adapter-preview/preview-command';

let installDefaultToolsetProcess: Promise<void> | undefined;

export const activate = async (context: ExtensionContext): Promise<CsolutionExtension> => {
    console.log(`Activating extension ${manifest.PACKAGE_NAME}`);

    TextFile.setErrorReporter(vscodeUtils.showErrorMessage);
    context.subscriptions.push({ dispose: () => {
        TextFile.setErrorReporter();
    } });

    const docManager = new DocManager(path.join(context.extensionPath, 'dist', 'arm-docs.json'), undefined, fileWatcherProvider);

    // Companion Extensions
    type SerialMonitorExtension = {
        getApi: (version: Version, context: ExtensionContext) => SerialMonitorApi;
    }
    const serialMonitorExtension = new ExtensionApiWrapper<SerialMonitorApi, SerialMonitorExtension>(
        'ms-vscode.vscode-serial-monitor',
        (exports, context) => exports.getApi(Version.v0, context)
    );

    // Event hub
    const eventHub = new SolutionEventHub();

    // VS Code API providers
    const configurationProvider = new ConfigurationProviderImpl(context);
    const vcpkgManager = new VcpkgManager();
    const envManager = new EnvironmentManager(configurationProvider, vcpkgManager);
    const processManager = new ProcessManagerImpl(envManager);
    const outputChannelProvider = new OutputChannelProviderImpl(context);

    const externalFileOpener = new OpenFileExternal();

    initUtils(configurationProvider, undefined);

    installDefaultToolsetProcess = vcpkgManager.acquireDefaultToolsetMdk(); // install default toolset for MDK6

    const environmentManagerApiProvider = new ExtensionApiProviderImpl<EnvironmentManagerApiV1, EnvironmentManagerExtension>('Arm.environment-manager', 1);
    const configureVcpkgForSolution = getConfigureVcpkgForSolution(environmentManagerApiProvider);

    const globalStateProvider = new GlobalStateImpl(context.globalState);
    const activeSolutionTracker = new ActiveSolutionTrackerImpl(
        commandsProvider,
        fileWatcherProvider,
        workspaceFoldersProvider,
        workspaceFsProvider,
        configurationProvider,
    );

    const solutionRootsWatcher = new SolutionRootsWatcher(fileWatcherProvider, workspaceFoldersProvider, workspaceFsProvider, commandsProvider);

    const csolutionService = new CsolutionService(
        envManager,
        commandsProvider,
        eventHub,
    );

    const rpcData = new SolutionRpcData(csolutionService);

    const toolsEnvironment = new ToolsEnvironment(envManager, environmentManagerApiProvider);
    const solutionManager = new SolutionManagerImpl(
        activeSolutionTracker,
        eventHub,
        rpcData,
        commandsProvider,
        environmentManagerApiProvider,
        envManager,
        docManager,
        toolsEnvironment);

    initUtils(configurationProvider, solutionManager);

    const handleBuildEnoent = getHandleBuildEnoent(
        solutionManager,
        environmentManagerApiProvider,
        commandsProvider,
        configureVcpkgForSolution,
        window,
        workspace
    );
    const cmsisToolboxManager = new CmsisToolboxManagerImpl(
        processManager,
        handleBuildEnoent,
        csolutionService,
        envManager,
    );
    const buildRunner = new BuildRunner(
        cmsisToolboxManager,
    );

    const buildTaskProvider = new BuildTaskProviderImpl(buildRunner, undefined, undefined, solutionManager);
    const pyocdTaskProvider = new PyocdTaskProvider(() => envManager.getEnvironmentVariables());
    pyocdTaskProvider.activate(context);
    const buildTaskDefinitionBuilder = new BuildTaskDefinitionBuilderImpl(solutionManager, configurationProvider);
    const compileCommandsGenerator = new CompileCommandsGenerator(buildTaskProvider, buildTaskDefinitionBuilder, eventHub, outputChannelProvider, commandsProvider);

    const solutionConverterImpl = new SolutionConverterImpl(
        eventHub,
        configurationProvider,
        outputChannelProvider,
        cmsisToolboxManager,
    );

    const solutionProblems = new SolutionProblemsImpl(solutionManager, eventHub);
    const environmentVariablesSettingsCommand = new EnvironmentVariablesSettingsCommand(commandsProvider);
    const themeProvider = new ThemeProviderImpl();
    const statusBar = new StatusBar(solutionManager, cmsisToolboxManager, themeProvider);
    const fileOpenGroupOrchestrator = new FileOpenGroupOrchestratorImpl();
    const componentsManager = new ComponentsPacksWebviewMain(
        solutionManager,
        csolutionService,
        context,
        messageProvider,
        commandsProvider,
        externalFileOpener,
        undefined,
        fileOpenGroupOrchestrator,
    );
    const solarSearch = new SolarSearchClientImpl();
    const convertMdkToCsolution = new ConvertMdkToCsolutionCommand(commandsProvider, processManager, outputChannelProvider, workspaceFoldersProvider, messageProvider, workspaceFsProvider, globalStateProvider);
    const solutionInitialiserImp = new SolutionInitialiserImp(commandsProvider, workspaceFoldersProvider, configureVcpkgForSolution, messageProvider, globalStateProvider,);
    const createSolutionFromDataManager = getCreateSolutionFromDataManager(workspaceFsProvider, convertMdkToCsolution, workspace.findFiles);
    const solutionCreator = new SolutionCreatorImp(createSolutionFromDataManager, solutionInitialiserImp);
    const dataManager = new DataManager(
        new SolarDataSource(solarSearch, () => configurationProvider.getConfigVariableOrDefault<boolean>(manifest.CONFIG_USE_WEBSERVICES, true)),
        new CsolutionDataSource(csolutionService),
    );

    const createSolution = new CreateSolutionWebviewMain(
        context,
        solutionCreator,
        dataManager,
        messageProvider,
        commandsProvider,
        workspaceFoldersProvider,
        solutionManager,
        eventHub,
        configurationProvider,
    );
    const manageLayers = new ManageLayersWebviewMain(
        context,
        commandsProvider,
        messageProvider,
        solutionManager,
        eventHub,
    );

    const debugProvider = new DebugLaunchProvider(commandsProvider, solutionManager, configurationProvider);

    const addToGroupCommand = new AddToGroupCommand(workspaceFsProvider, commandsProvider, solutionManager);
    const deleteCommand = new DeleteCommand(commandsProvider, solutionManager);
    const editCommand = new EditCommand(commandsProvider);
    const copyHeaderCommand = new CopyHeaderCommand(commandsProvider);
    const openCommand = new OpenCommand(solutionManager, commandsProvider, externalFileOpener, undefined, fileOpenGroupOrchestrator);
    const documentCommand = new DocumentCommand(solutionManager, commandsProvider);
    const findCommand = new FindCommand(commandsProvider);
    const searchSolutionSourcesCommand = new SearchSolutionSourcesCommand(solutionManager, commandsProvider, workspaceFsProvider, messageProvider);
    const fileDecorationProviderManager = new FileDecorationProviderManagerImpl();
    const treeViewProviderImpl = new TreeViewProviderImpl(SolutionOutlineView.treeViewId, openCommand);
    const treeViewFileDecorationProvider = new TreeViewFileDecorationProvider(fileDecorationProviderManager, themeProvider);
    const mergeSessionCoordinator = new MergeSessionCoordinatorImpl(commandsProvider);
    const mergeCommand = new MergeCommand(commandsProvider, mergeSessionCoordinator, messageProvider);
    const buildCommand = new BuildCommand(buildTaskProvider, commandsProvider, buildTaskDefinitionBuilder, solutionManager, componentsManager);
    const runGeneratorCommand = new GeneratorCommand(commandsProvider, solutionManager, outputChannelProvider, cmsisToolboxManager, eventHub);
    const armclangDefineGetter = new ArmclangDefineGetter(processManager, workspaceFsProvider);
    const manageSolutionCustomEditorProvider = new ManageSolutionCustomEditorProvider(
        context,
        solutionManager,
        activeSolutionTracker,
        commandsProvider,
        configurationProvider,
        csolutionService,
        externalFileOpener,
    );
    context.subscriptions.push(window.registerCustomEditorProvider(
        ManageSolutionCustomEditorProvider.viewType,
        manageSolutionCustomEditorProvider,
        {
            webviewOptions: { retainContextWhenHidden: true },
            supportsMultipleEditorsPerDocument: false,
        }
    ));
    const manageSolutionEditors = registerManageSolutionCommand(commandsProvider, solutionManager, activeSolutionTracker, configurationProvider, fileOpenGroupOrchestrator);
    context.subscriptions.push(manageSolutionEditors);
    context.subscriptions.push(registerDebugAdapterPreview(context, commandsProvider, csolutionService));
    const getBinaryFile = new BinaryFileLocator(solutionManager, commandsProvider);
    const compileCommandsParser = new CompileCommandsParser(workspaceFsProvider);
    const clangdManager = new ClangdManager(solutionManager, configurationProvider, armclangDefineGetter, compileCommandsParser, workspaceFsProvider, commandsProvider);
    const targetPackCommand = new TargetPackCommandImpl(commandsProvider, solutionManager);
    const debugHardwareCommands = new DebugHardwareCommands(commandsProvider, solutionManager);
    const solutionOutline = new SolutionOutlineView(solutionManager, treeViewProviderImpl, globalStateProvider, treeViewFileDecorationProvider, configurationProvider);
    const cmsisCommands = new CmsisCommands(configurationProvider, commandsProvider, solutionManager, debugProvider, serialMonitorExtension, pyocdTaskProvider);
    const csolutionExtension = new CsolutionExtensionImpl(solutionCreator, buildTaskProvider, dataManager, solutionManager, csolutionService, toolsEnvironment, commandsProvider, solutionConverterImpl, clangdManager, cmsisCommands, pyocdTaskProvider);
    const buildStopCommand = new BuildStopCommand(commandsProvider, buildTaskProvider);
    const configurationWizardView = new ConfWizWebview(context);
    const solutionLanguageFeatures = new SolutionLanguageFeaturesProvider(solutionManager);
    const packInstallCommands = new PackInstallCommands(commandsProvider, cmsisToolboxManager, outputChannelProvider);
    const protocolHandler = new ProtocolHandler(cmsisToolboxManager, outputChannelProvider);
    const openArmExamplesCommand = new OpenArmExamplesCommand(commandsProvider, externalFileOpener);

    await envManager.activate(context);
    context.subscriptions.push(docManager);
    const docsDirectory = path.join(homedir(), '.cmsis');
    await docManager.initialize(docsDirectory);
    const refreshDocuments = (changedPath: string) => void docManager.refreshDocuments(changedPath).catch(console.error);
    context.subscriptions.push(fileWatcherProvider.watchFiles(new RelativePattern(docsDirectory, '{docs.yml,docs/**/*}'), {
        onCreate: refreshDocuments, onChange: refreshDocuments, onDelete: refreshDocuments,
    }));

    const activations = [
        eventHub.activate(context),
        csolutionService.activate(context),
        solutionManager.activate(context),
        buildTaskProvider.activate(context),
        buildCommand.activate(context),
        runGeneratorCommand.activate(context),
        convertMdkToCsolution.activate(context),
        solutionConverterImpl.activate(context),
        compileCommandsGenerator.activate(context),
        solutionProblems.activate(context),
        environmentVariablesSettingsCommand.activate(context),
        clangdManager.activate(context),
        componentsManager.activate(context),
        createSolution.activate(context),
        manageLayers.activate(context),
        getBinaryFile.activate(context),
        csolutionExtension.activate(context),
        solutionOutline.activate(context),
        targetPackCommand.activate(context),
        debugHardwareCommands.activate(context),
        solutionLanguageFeatures.activate(context),
        addToGroupCommand.activate(context),
        deleteCommand.activate(context),
        editCommand.activate(context),
        copyHeaderCommand.activate(context),
        openCommand.activate(context),
        documentCommand.activate(context),
        findCommand.activate(context),
        searchSolutionSourcesCommand.activate(context),
        mergeCommand.activate(context),
        cmsisCommands.activate(context),
        configurationWizardView.activate(),
        statusBar.activate(context),
        packInstallCommands.activate(context),
        cmsisToolboxManager.activate(context),
        treeViewFileDecorationProvider.activate(context),
        buildStopCommand.activate(context),
        protocolHandler.activate(context),
        debugProvider.activate(context),
        serialMonitorExtension.activate(context),
        solutionRootsWatcher.activate(context),
        openArmExamplesCommand.activate(context),
        // activeSolutionTracker triggers an event by activation that can be consumed only if the receiver is already activated ,
        // Saving Manage Solution can reload the RPC server's active solution.
        activeSolutionTracker.activate(context, async currentPath =>
            await componentsManager.confirmPendingChanges(currentPath)
            && manageSolutionEditors.confirmSolutionChange(currentPath)),
    ];

    await Promise.all(activations);

    console.log(`Extension ${manifest.PACKAGE_NAME} activated`);

    return csolutionExtension;
};

export const deactivate = async (): Promise<void> => {
    const deactivations = [];
    if (installDefaultToolsetProcess) {
        deactivations.push(installDefaultToolsetProcess);
    }
    await Promise.all(deactivations);
};
