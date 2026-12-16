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

import { EventEmitter, ExtensionContext } from 'vscode';
import { CONFIG_AUTO_CONFIGURE_TELNET_PORT_MONITOR, PACKAGE_NAME } from '../../manifest';
import { CommandsProvider } from '../../vscode-api/commands-provider';
import * as vscode from 'vscode';
import { DebugLaunchProvider } from '../../debug/debug-launch-provider';
import { SolutionManager } from '../../solutions/solution-manager';
import { IExtensionApiWrapper } from '../../vscode-api/extension-api-wrapper';
import { SerialMonitorApi } from '@microsoft/vscode-serial-monitor-api';
import { TCPPortMonitor } from '../../tcp-port-monitor/tcp-port-monitor';
import { ConfigurationProvider } from '../../vscode-api/configuration-provider';
import { PYOCD_TASK_TYPE, PyocdTaskProvider } from '../../debug/pyocd-task-provider';


type executionState = 'idle' | 'running' | 'debugging' | 'loading' | 'erasing' | 'unconfigured';
type DebugMode = 'launch' | 'attach';
type SessionMatcher = (session: vscode.DebugSession) => boolean;
type DebugCompound = { name: string; configurations: (string | { name: string; folder: string })[] };
const trackedTasks = ['CMSIS Load+Run', 'CMSIS Load', 'CMSIS Run', 'CMSIS Erase'];

interface DebugContext {
    configName: string | undefined;
    folder: vscode.Uri | undefined;
    solutionPath: string;
    activeTarget: string;
}

interface TaskLifecycle {
    name: string;
    started: boolean;
    processStarted: boolean;
    exitCode?: number;
    stoppedManually?: boolean;
    isSingleTask?: boolean;
}

export class CmsisCommands {
    public static readonly loadAndRunCommandId = `${PACKAGE_NAME}.cmsisLoadAndRun`;
    public static readonly disabledLoadAndRun = `${PACKAGE_NAME}.cmsisDisabledLoadAndRun`;
    public static readonly stopRunCommandId = `${PACKAGE_NAME}.cmsisStopRun`;
    public static readonly loadAndDebugCommandId = `${PACKAGE_NAME}.cmsisLoadAndDebug`;
    public static readonly disabledLoadAndDebug = `${PACKAGE_NAME}.cmsisDisabledLoadAndDebug`;
    public static readonly attachDebuggerCommandId = `${PACKAGE_NAME}.cmsisAttachDebugger`;
    public static readonly detachDebugger = `${PACKAGE_NAME}.cmsisDetachDebugger`;
    public static readonly eraseCommandId = `${PACKAGE_NAME}.cmsisErase`;
    public static readonly loadCommandId = `${PACKAGE_NAME}.cmsisLoad`;
    public static readonly runCommandId = `${PACKAGE_NAME}.cmsisRun`;
    public static readonly targetInfo = `${PACKAGE_NAME}.cmsisTargetInfo`;

    private readonly eventEmitter = new EventEmitter<void>();
    private readonly taskLifecycles = new Map<string, TaskLifecycle>();
    private readonly pendingStarts = new Map<SessionMatcher, DebugMode>();
    private readonly debugSessions = new Map<string, { session: vscode.DebugSession; mode: DebugMode; stopRequested?: boolean }>();

    constructor(
        private readonly configProvider: ConfigurationProvider,
        private readonly commandsProvider: CommandsProvider,
        private readonly solutionManager: SolutionManager,
        private readonly debugLaunchProvider: DebugLaunchProvider,
        private readonly serialMonitorExtension: IExtensionApiWrapper<SerialMonitorApi>,
        private readonly pyocdTaskProvider?: Pick<PyocdTaskProvider, 'onDidEndTask' | 'stopTask'>,
    ) {
    }

    public async activate(context: Pick<ExtensionContext, 'subscriptions'>) {
        await this.setExecStateBasedOnCSol();

        // CustomExecution has no OS process events. Use the managed terminal's
        // result before VS Code emits onDidEndTask to preserve lifecycle state.
        this.pyocdTaskProvider?.onDidEndTask(({ task, exitCode }) => {
            const lifecycle = this.taskLifecycles.get(task.name);
            if (lifecycle) {
                lifecycle.exitCode = exitCode;
            }
            if (task.name === 'CMSIS Load' && exitCode !== 0 && exitCode !== 130) {
                vscode.window.showErrorMessage('CMSIS Load task failed before launch.');
                if (!lifecycle?.stoppedManually) {
                    this.setExecutionState('idle');
                }
            }
        }, undefined, context.subscriptions);

        context.subscriptions.push(
            this.solutionManager.onDidSetupCompleted(async () => {
                await this.setExecStateBasedOnCSol();
            }),

            vscode.workspace.onDidChangeConfiguration(async (event) => {
                const workspaceFolder = this.solutionManager.workspaceFolder;
                if (!workspaceFolder) {
                    return;
                }
                if (event.affectsConfiguration('launch', workspaceFolder)) {
                    await this.updateTaskAndLaunchContexts();
                }
            }),

            vscode.tasks.onDidStartTask(event => {
                const taskName = event.execution.task.name;
                if (!trackedTasks.includes(taskName)) {
                    return;
                }

                const lifecycle = this.taskLifecycles.get(taskName);
                this.taskLifecycles.set(taskName, {
                    name: taskName,
                    started: true,
                    processStarted: false,
                    isSingleTask: lifecycle?.isSingleTask ?? false
                });
                if (event.execution.task.definition.type === PYOCD_TASK_TYPE) {
                    this.setExecutionState(taskName === 'CMSIS Load' ? 'loading' : taskName === 'CMSIS Erase' ? 'erasing' : 'running');
                }
            }),

            vscode.tasks.onDidStartTaskProcess(event => {
                const taskName = event.execution.task.name;
                if (!trackedTasks.includes(taskName)) {
                    return;
                }

                const lifecycle = this.taskLifecycles.get(taskName);
                if (lifecycle) {
                    lifecycle.processStarted = true;
                }

                const load = this.taskLifecycles.get('CMSIS Load');
                if (taskName === 'CMSIS Load' && load?.processStarted) {
                    this.setExecutionState('loading');
                }

                const run = this.taskLifecycles.get('CMSIS Run');
                if (load?.exitCode === 0 && run?.processStarted) {
                    this.setExecutionState('running');
                }
            }),

            vscode.tasks.onDidEndTaskProcess(event => {
                const taskName = event.execution.task.name;
                if (!trackedTasks.includes(taskName)) {
                    return;
                }

                const lifecycle = this.taskLifecycles.get(taskName);
                if (lifecycle) {
                    lifecycle.exitCode = event.exitCode;
                }

                if (event.execution.task.name === 'CMSIS Load' && event.exitCode !== 0) {
                    vscode.window.showErrorMessage('CMSIS Load task failed before launch.');
                    if (!lifecycle?.stoppedManually) {
                        this.setExecutionState('idle');
                    }
                }
            }),

            vscode.tasks.onDidEndTask((event) => {
                const taskName = event.execution.task.name;
                if (!trackedTasks.includes(taskName)) {
                    return;
                }

                const lifecycle = this.taskLifecycles.get(taskName);
                if (!lifecycle || lifecycle.stoppedManually) {
                    return;
                }

                const isLoad = lifecycle.name === 'CMSIS Load';
                const isSuccess = lifecycle.exitCode === 0;

                if (isLoad && isSuccess) {
                    this.setExecutionState(lifecycle.isSingleTask ? 'idle' : 'loading');
                    lifecycle.isSingleTask = false;
                } else { // if user terminates from terminal or task ends on its own
                    this.setExecutionState('idle');
                }
                this.eventEmitter.fire();
            }),

            // track debug sessions and update execution states
            vscode.debug.onDidStartDebugSession(session => {
                const mode = this.getDebugSessionMode(session);
                if (mode) {
                    this.debugSessions.set(session.id, { session, mode });
                    if (this.debugSessions.size === 1) {
                        this.startSerialMonitors();
                    }
                    vscode.window.showInformationMessage(`Debug session started: ${mode === 'launch' ? 'Launch' : 'Attach'} mode`);
                }
            }),

            vscode.debug.onDidTerminateDebugSession(session => {
                const tracked = this.debugSessions.get(session.id);
                if (tracked) {
                    this.debugSessions.delete(session.id);
                    if (this.debugSessions.size === 0) {
                        this.stopSerialMonitors();
                        this.setExecutionState(tracked.mode === 'attach' && !tracked.stopRequested ? 'running' : 'idle');
                    }
                    vscode.window.showInformationMessage(`Debug session ended: ${session.name}`);
                }
            }),

            vscode.debug.onDidReceiveDebugSessionCustomEvent(event => {
                if (event.event === 'output') {
                    const output = event.body?.output ?? '';
                    if (output.includes('Error') || output.includes('failed')) {
                        vscode.window.showErrorMessage('Debugger error output:', output);
                        this.setExecutionState('idle');
                    }
                }
            }),

            this.commandsProvider.registerCommand(CmsisCommands.loadAndRunCommandId, () => {
                this.runCmsisTask('CMSIS Load+Run');
            }),

            this.commandsProvider.registerCommand(CmsisCommands.stopRunCommandId, () => {
                this.stopCmsisTask('CMSIS');
            }),

            this.commandsProvider.registerCommand(CmsisCommands.loadAndDebugCommandId, () => {
                void this.loadAndDebug();
            }),

            this.commandsProvider.registerCommand(CmsisCommands.attachDebuggerCommandId, () => {
                void this.attachDebugger();
            }),

            this.commandsProvider.registerCommand(CmsisCommands.detachDebugger, () => {
                void this.stopDebugSession();
            }),

            this.commandsProvider.registerCommand(CmsisCommands.eraseCommandId, () => {
                this.runCmsisTask('CMSIS Erase', 'erasing');
            }),

            this.commandsProvider.registerCommand(CmsisCommands.loadCommandId, () => {
                this.runCmsisTask('CMSIS Load', 'loading', true);
            }),

            this.commandsProvider.registerCommand(CmsisCommands.runCommandId, () => {
                this.runCmsisTask('CMSIS Run', 'running');
            }),

            this.commandsProvider.registerCommand(CmsisCommands.disabledLoadAndRun, () => {

            }),
            this.commandsProvider.registerCommand(CmsisCommands.disabledLoadAndDebug, () => {

            }),
            this.commandsProvider.registerCommand(CmsisCommands.targetInfo, () => {
                this.runCmsisTask('CMSIS TargetInfo');
            }),
        );
    }

    private readonly serialMonitors: TCPPortMonitor[] = [];

    private startSerialMonitors(): void {
        const enableSerialMonitor = this.configProvider.getConfigVariableOrDefault(CONFIG_AUTO_CONFIGURE_TELNET_PORT_MONITOR, false);
        if (!enableSerialMonitor) {
            return;
        }
        const api = this.serialMonitorExtension.api;
        if (!api) {
            return;
        }
        const cbuildRunYml = this.solutionManager.getCsolution()?.cbuildRunYml;
        if (!cbuildRunYml) {
            return;
        }
        cbuildRunYml.load();
        for (const stdio of cbuildRunYml.getStdio()) {
            const port = stdio.port;
            if (stdio.mode === 'monitor' && port !== undefined) {
                this.serialMonitors.push(
                    new TCPPortMonitor(port, () => {
                        const portPromise = api.startMonitoringTCPConnection({ host: 'localhost', port, swoEnabled: false });
                        portPromise.then(() => {
                            vscode.commands.executeCommand('workbench.debug.action.focusRepl');
                        });
                        return { dispose: async () => { (await portPromise).stopMonitoring(); } };
                    })
                );
            }
        }
    }

    private stopSerialMonitors() {
        let monitor: TCPPortMonitor | undefined;
        while ((monitor = this.serialMonitors.pop()) !== undefined) {
            monitor.dispose();
        }
    }


    private async setExecStateBasedOnCSol(): Promise<void> {
        this.setExecutionState(this.isCSolution() ? 'idle' : 'unconfigured');
        await this.updateTaskAndLaunchContexts();
    }


    private setExecutionState(state: executionState) {
        vscode.commands.executeCommand('setContext', `${PACKAGE_NAME}.executionState`, state);

        const isActive = this.isCSolution();

        vscode.commands.executeCommand('setContext', 'canStartRun', isActive && state === 'idle');
        vscode.commands.executeCommand('setContext', 'canStopRun', isActive && state !== 'idle');
        vscode.commands.executeCommand('setContext', 'canAttachDebug', isActive && state === 'running');
        vscode.commands.executeCommand('setContext', 'canDetachDebug', isActive && state === 'debugging');
        vscode.commands.executeCommand('setContext', 'canStartDebug', isActive && state === 'idle');
    }

    private async updateTaskAndLaunchContexts(): Promise<void> {
        const workspaceFolder = this.solutionManager.workspaceFolder;
        if (!workspaceFolder) {
            return;
        }

        const workspaceTasks = await this.getTasksFromWorkspace();

        const debugConfigs = this.getDebugConfigurationNames(workspaceFolder);

        const hasTask = (name: string): boolean =>
            workspaceTasks.some(task => task.name === name);

        vscode.commands.executeCommand('setContext', 'hasLoadRunTask', hasTask('CMSIS Load+Run'));
        vscode.commands.executeCommand('setContext', 'hasEraseTask', hasTask('CMSIS Erase'));
        vscode.commands.executeCommand('setContext', 'hasRunTask', hasTask('CMSIS Run'));
        vscode.commands.executeCommand('setContext', 'hasLoadTask', hasTask('CMSIS Load'));

        const launchConfigName = this.debugLaunchProvider.activeLaunchConfiguration;
        vscode.commands.executeCommand(
            'setContext',
            'hasDebugConfig',
            launchConfigName ? debugConfigs.has(launchConfigName) : false
        );

        const attachConfigName = this.debugLaunchProvider.activeAttachConfiguration;
        vscode.commands.executeCommand(
            'setContext',
            'hasAttachConfig',
            attachConfigName ? debugConfigs.has(attachConfigName) : false
        );
    }

    private getDebugConfigurationNames(folder: vscode.Uri): Set<string> {
        const launch = vscode.workspace.getConfiguration('launch', folder);
        return new Set(['configurations', 'compounds'].flatMap(key =>
            (launch.get<{ name: string }[]>(key) ?? []).map(entry => entry.name)));
    }

    private getDebugSessionMode(session: vscode.DebugSession): DebugMode | undefined {
        for (const [matches, mode] of this.pendingStarts) {
            if (matches(session)) {
                return mode;
            }
        }
        const folder = this.solutionManager.workspaceFolder;
        if (!folder) {
            return undefined;
        }
        const selections = { launch: this.debugLaunchProvider.activeLaunchConfiguration, attach: this.debugLaunchProvider.activeAttachConfiguration };
        return (['launch', 'attach'] as const).find(mode => {
            const selected = selections[mode];
            return selected && this.sessionMatcher(folder, selected)(session);
        });
    }

    private sessionMatcher(folder: vscode.Uri, selected: string): SessionMatcher {
        const compounds = vscode.workspace.getConfiguration('launch', folder).get<DebugCompound[]>('compounds') ?? [];
        const compound = compounds.find(entry => entry.name === selected);
        if (!compound?.configurations) {
            return session => session.workspaceFolder?.uri.toString() === folder.toString() && session.name === selected;
        }
        const members = compound.configurations.map(member => {
            if (typeof member !== 'string') {
                return member;
            }
            const candidates = vscode.workspace.workspaceFolders?.filter(candidate =>
                vscode.workspace.getConfiguration('launch', candidate.uri).get<{ name: string }[]>('configurations')
                    ?.some(config => config.name === member)) ?? [];
            const owner = candidates.length === 1 ? candidates[0] : candidates.find(candidate => candidate.uri.toString() === folder.toString());
            return { name: member, folder: owner?.name };
        });
        return session => members.some(member => member.folder !== undefined && member.folder === session.workspaceFolder?.name && member.name === session.name);
    }

    private isCSolution(): boolean {
        const csolution = this.solutionManager.getCsolution();
        return !!csolution?.cbuildYmlRoot && csolution.cbuildYmlRoot.size > 0;
    }

    private isCSolutionActive(): boolean {
        return !!this.solutionManager.loadState.solutionPath;
    }

    private async runCmsisTask(taskName: string, state?: executionState, isSingleTask?: boolean): Promise<void> {
        let task: vscode.Task | undefined;

        if (taskName === 'CMSIS TargetInfo') {
            task = await this.readTargetInfo(taskName);
        } else {
            const tasks = await this.getTasksFromWorkspace();
            task = tasks.find(task => task.name === taskName);
        }

        if (task) {
            const singleTaskFlag = (taskName === 'CMSIS Load') ? !!isSingleTask : undefined;
            this.taskLifecycles.set(task.name, { name: task.name, started: true, processStarted: false, isSingleTask: singleTaskFlag });
            vscode.tasks.executeTask(task);
            if (state) {
                this.setExecutionState(state);
            }
        } else {
            vscode.window.showErrorMessage(`Task '${taskName}' not found`);
        }
    }

    public async readTargetInfo(taskName: string): Promise<vscode.Task> {
        if (this.isCSolution() && this.isCSolutionActive()) {
            const tasks = await this.getTasksFromWorkspace();
            const targetInfoTask = tasks.find(task => task.name === taskName);

            if (targetInfoTask) {
                return targetInfoTask;
            }
        }
        // Fallback: Create a standalone target info task that doesn't require cbuild-run.yml
        // This allows the command to work without an active CMSIS solution

        return new vscode.Task(
            { type: 'shell' },
            vscode.TaskScope.Global,
            'Target Information',
            'CMSIS',
            new vscode.ShellExecution('pyocd list'),
            []
        );
    }

    private async stopCmsisTask(taskName: string): Promise<void> {
        for (const exec of vscode.tasks.taskExecutions) {
            const name = exec.task.name;
            if (name.startsWith(taskName)) {
                const lifecycle = this.taskLifecycles.get(name);
                if (lifecycle) {
                    lifecycle.stoppedManually = true;
                }
                if (!this.pyocdTaskProvider?.stopTask(exec.task)) {
                    exec.terminate();
                }
            }
        }
        if (this.debugSessions.size) {
            for (const tracked of this.debugSessions.values()) {
                tracked.stopRequested = true;
            }
            await this.stopDebugSession();
        } else {
            this.resetExecutionState();
        }
    }

    private async stopPendingTasks(): Promise<void> {
        // kill only running VS Code tasks that are tracked
        for (const exec of vscode.tasks.taskExecutions) {
            if (trackedTasks.includes(exec.task.name)) {
                exec.terminate();
            }
        }

        this.resetExecutionState();
    }

    private resetExecutionState(): void {
        this.setExecutionState('idle');
        // notify other extension's views
        this.eventEmitter.fire();
    }

    private async stopDebugSession(): Promise<void> {
        await Promise.all(Array.from(this.debugSessions.values(), ({ session }) => vscode.debug.stopDebugging(session)));
    }

    public async loadAndDebug(): Promise<boolean> {
        await this.debugLaunchProvider.waitForConfiguration();
        return this.validateAndStartDebugging(
            this.debugLaunchProvider.activeLaunchConfiguration,
            this.reportDebugConfigError.bind(this),
            'launch'
        );
    }

    public async attachDebugger(): Promise<boolean> {
        await this.debugLaunchProvider.waitForConfiguration();
        return this.validateAndStartDebugging(
            this.debugLaunchProvider.activeAttachConfiguration,
            this.reportAttachConfigError.bind(this),
            'attach'
        );
    }

    private async validateAndStartDebugging(
        configName: string | undefined,
        errorReporter: (configName: string | undefined, workspaceFolder: vscode.Uri | undefined, solutionPath: string, activeTarget: string) => void,
        mode: DebugMode
    ): Promise<boolean> {
        const folderUri = this.solutionManager.workspaceFolder;
        const workspaceFolder = folderUri && vscode.workspace.getWorkspaceFolder(folderUri);
        const solution = this.solutionManager.getCsolution();
        const solPath = solution?.solutionPath ?? '<unknown solution>';
        const activeTarget = solution?.getActiveTargetType() ?? '<unknown target>';

        const missingConfig = !configName || (workspaceFolder && !this.getDebugConfigurationNames(workspaceFolder.uri).has(configName));
        if (missingConfig || !workspaceFolder || !configName) {
            errorReporter(missingConfig ? undefined : configName, workspaceFolder?.uri, solPath, activeTarget);
            return false;
        }

        const matches = this.sessionMatcher(workspaceFolder.uri, configName);
        this.pendingStarts.set(matches, mode);
        try {
            const started = await this.startDebugging(configName, workspaceFolder);
            if (started) {
                this.setExecutionState(mode === 'launch' ? 'loading' : 'debugging');
            } else {
                this.stopPendingTasks();
            }
            return started;
        } catch (error) {
            vscode.window.showErrorMessage(`Unexpected error while starting debugger: ${error}`);
            this.stopPendingTasks();
            return false;
        } finally {
            this.pendingStarts.delete(matches);
        }
    }

    private async startDebugging(configName: string, workspaceFolder: vscode.WorkspaceFolder): Promise<boolean> {
        const success = await vscode.debug.startDebugging(workspaceFolder, configName);

        if (success) {
            vscode.commands.executeCommand('workbench.debug.action.focusRepl');
            vscode.commands.executeCommand('workbench.view.debug');
            return true;
        } else {
            vscode.window.showErrorMessage(`Failed to start debugging with configuration "${configName}".`);
            return false;
        }
    }

    private reportDebugConfigError(
        configName: string | undefined,
        folder: vscode.Uri | undefined,
        solutionPath: string,
        activeTarget: string
    ): void {
        const context: DebugContext = { configName, folder, solutionPath, activeTarget };
        this.showDebugErrorMessage(context, 'Unable to start debugging', 'no debugger configuration');
    }

    private reportAttachConfigError(
        configName: string | undefined,
        folder: vscode.Uri | undefined,
        solutionPath: string,
        activeTarget: string
    ): void {
        const context: DebugContext = { configName, folder, solutionPath, activeTarget };
        this.showDebugErrorMessage(context, 'Unable to attach debugger', 'no attach configuration');
    }


    private showDebugErrorMessage(
        context: DebugContext,
        prefix: string,
        configMessage: string
    ): void {
        const issues: string[] = [];
        if (!context.configName) {
            issues.push(`${configMessage} provided for '${context.solutionPath}' and target '${context.activeTarget}'`);
        }
        if (!context.folder) {
            issues.push('missing workspace folder');
        }

        const message = `${prefix}: ${issues.join(', ')}.`;
        vscode.window.showErrorMessage(message);
    }

    public async getTasksFromWorkspace(): Promise<vscode.Task[]> {
        const workspaceFolder = this.solutionManager.workspaceFolder;
        if (!workspaceFolder) {
            return [];
        }

        const tasks = await vscode.tasks.fetchTasks();

        // match only tasks scoped to this folder
        return tasks.filter(task =>
            (task.source === 'Workspace' || task.definition.type === PYOCD_TASK_TYPE) &&
            this.isTaskInWorkspaceFolder(task, workspaceFolder)
        );
    }

    private isTaskInWorkspaceFolder(task: vscode.Task, folderUri: vscode.Uri): boolean {
        return typeof task.scope === 'object' &&
            'uri' in task.scope &&
            task.scope.uri.toString() === folderUri.toString();
    }
}
