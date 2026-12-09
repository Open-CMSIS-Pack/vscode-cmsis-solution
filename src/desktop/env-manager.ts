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

import * as vscode from 'vscode';
import { constructor } from '@open-cmsis-pack/cmsis-common/constructor';
import { ConfigurationProvider } from '../vscode-api/configuration-provider';
import path from 'path';
import { Optional } from '@open-cmsis-pack/cmsis-common/type-helper';
import { CONFIG_ENVIRONMENT_VARIABLES, OPEN_ENV_VAR_SETTINGS_COMMAND_ID, PACKAGE_NAME } from '../manifest';
import process from 'process';
import { PythonEnvironment, PythonEnvironmentApi } from '../vscode-api/ms-python.vscode-python-envs.api';
import { extendEnvWithCmsisSettings } from '../util';
import { getCmsisToolboxRoot, pathsEqual, setPackRootEnvironment } from '../utils/path-utils';
import type { VcpkgManager } from '../vcpkg/vcpkg-manager';
import type { VcpkgResults } from '@arm-software/vscode-environment-manager';

const DEFAULT_PATH_VAR = (process.platform === 'win32') ? 'Path' : 'PATH';
const ENV_VAR_NAME_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const ENV_VAR_SETTINGS_NAME = `${PACKAGE_NAME}.${CONFIG_ENVIRONMENT_VARIABLES}`;
const OPEN_SETTINGS_ACTION = 'Open Environment Variables Settings';
const CMSIS_DEBUGGER_EXTENSION_ID = 'arm.vscode-cmsis-debugger';

/** Bound for waiting on workspace tool activation before proceeding with a best-effort environment. */
export const TOOL_ACTIVATION_TIMEOUT_MS = 60_000;

export interface EnvironmentManager {
    activate(context: vscode.ExtensionContext): Promise<void>;
    augmentEnv(env: Environment | undefined): Environment;
    /**
     * Waits (bounded) for workspace tool activation, then returns the augmented
     * environment snapshot for process spawns. Proceeds with a warning when
     * activation fails, times out, or is unavailable.
     * @param baseEnv Base environment of the caller; defaults to the standard base.
     */
    resolveEnvironment(baseEnv?: NodeJS.ProcessEnv): Promise<Environment>;
    /**
     * Waits for workspace tool activation to settle (complete or definitively
     * fail), bounded by ceilingMs; proceeds with a warning instead of rejecting.
     */
    waitForToolActivation(ceilingMs?: number): Promise<void>;
    /** Latest workspace tool activation results; undefined before activation. */
    readonly vcpkgResults: VcpkgResults | undefined;
    /**
     * Sets the owning workspace folder of the active solution. Folder-scoped
     * sources (Python environment, configured variables, activation waits, cwd)
     * follow this scope; cached Python values are preserved for same-folder
     * updates and refreshed on folder switches.
     */
    setActiveScope(folder: vscode.Uri | undefined): Promise<void>;
    /** Owning workspace folder of the active solution, when one is set. */
    readonly activeScope: vscode.Uri | undefined;
    getEnvironmentVariables(): NodeJS.ProcessEnv;
    getConfiguredEnvironmentVariables(): NodeJS.ProcessEnv;

    readonly onDidChangeEnvVars: vscode.Event<void>;
}

export interface Environment {
    readonly vars: NodeJS.ProcessEnv;
    applyMutator(variable: string, mutator: vscode.EnvironmentVariableMutator): Environment;
}

class EnvironmentImpl implements Environment {
    private readonly env: NodeJS.ProcessEnv;

    constructor(
        env: NodeJS.ProcessEnv = extendEnvWithCmsisSettings(process.env),
        private readonly additionalEnv: NodeJS.ProcessEnv = {},
    ) {
        this.env = { ...env };
    }

    public get vars(): NodeJS.ProcessEnv {
        return EnvironmentImpl.expand({ ...this.env }, this.additionalEnv);
    }

    public applyMutator(variable: string, mutator: vscode.EnvironmentVariableMutator): Environment {
        const key = this.findVariableKey(variable) ?? variable;
        switch (mutator.type) {
            case vscode.EnvironmentVariableMutatorType.Append:
                this.env[key] = (this.env[key] ?? '') + mutator.value;
                break;
            case vscode.EnvironmentVariableMutatorType.Prepend:
                this.env[key] = mutator.value + (this.env[key] ?? '');
                break;
            case vscode.EnvironmentVariableMutatorType.Replace:
                this.env[key] = mutator.value;
                break;
        }
        return this;
    }

    protected findVariableKey(variable: string): string | undefined {
        const lowerVariable = variable.toLocaleLowerCase();
        for (const key of Object.keys(this.env)) {
            if (key.toLocaleLowerCase() === lowerVariable) {
                return key;
            }
        }
        return undefined;
    }

    protected static applyOSpatch(vars: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
        if ((process.platform === 'win32') && !('HOME' in vars)) {
            vars['HOME'] = vars['USERPROFILE'];
        } else if (!('USERPROFILE' in vars)) {
            vars['USERPROFILE'] = vars['HOME'];
        }
        return vars;
    }

    protected static expand(vars: NodeJS.ProcessEnv, additionalEnv: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
        const processEnv = EnvironmentImpl.applyOSpatch({ ...additionalEnv, ...vars });
        for (const [key, value] of Object.entries(vars)) {
            if (value) {
                const expandables = [...value.matchAll(/\$(\w+)|\${(\w+)}|%(\w+)%/g)];
                for (const element of expandables) {
                    const varName = element[1] ?? element[2] ?? element[3];
                    if (varName in processEnv) {
                        vars[key] = vars[key]?.replaceAll(element[0], processEnv[varName] ?? '');
                    }
                }
            }
        }
        return vars;
    }
}

class PythonEnvironmentExtensionWrapper {
    private pyenvApi: Optional<PythonEnvironmentApi> = undefined;
    private pyenv: Optional<PythonEnvironment> = undefined;
    private pyenvVars: Optional<NodeJS.ProcessEnv> = undefined;
    private scopeFolder: vscode.Uri | undefined;
    private scopeResolved = false;
    private readonly disposables: vscode.Disposable[] = [];

    async activate(context: vscode.ExtensionContext) {
        context.subscriptions.push(
            vscode.extensions.onDidChange(() => this.activatePythonEnvApi()),
            { dispose: () => this.dispose() },
        );
        await this.activatePythonEnvApi();
    }

    private dispose(): void {
        this.pyenvApi = undefined;
        this.pyenv = undefined;
        this.pyenvVars = undefined;
        this.scopeResolved = false;
        this.disposables.forEach(d => d.dispose());
        this.disposables.length = 0;
    }

    /**
     * Follows the active solution's owning folder: cached values are preserved
     * for same-folder updates and refreshed when the folder changes.
     */
    public async setScope(folder: vscode.Uri | undefined): Promise<void> {
        const previous = this.effectiveScope();
        this.scopeFolder = folder;
        const next = this.effectiveScope();
        if (this.scopeResolved && pathsEqual(previous?.fsPath, next?.fsPath)) {
            return;
        }
        await this.activatePythonEnv();
    }

    private effectiveScope(): vscode.Uri | undefined {
        return this.scopeFolder ?? vscode.workspace.workspaceFolders?.[0]?.uri;
    }

    public augmentEnv(env: Environment): Environment {
        if (this.pyenv) {
            env.applyMutator(DEFAULT_PATH_VAR, {
                type: vscode.EnvironmentVariableMutatorType.Prepend,
                value: path.dirname(this.pyenv.environmentPath.fsPath) + path.delimiter,
                options: { applyAtProcessCreation: true },
            });
            env.applyMutator('VIRTUAL_ENV', {
                type: vscode.EnvironmentVariableMutatorType.Replace,
                value: this.pyenv.sysPrefix,
                options: { applyAtProcessCreation: true },
            });
        }
        if (this.pyenvVars) {
            for (const [key, value] of Object.entries(this.pyenvVars)) {
                if (value !== undefined) {
                    env.applyMutator(key, {
                        type: vscode.EnvironmentVariableMutatorType.Replace,
                        value: value,
                        options: { applyAtProcessCreation: true },
                    });
                }
            }
        }
        return env;
    }

    private async activatePythonEnvApi() {
        const pythonEnvsExtension = vscode.extensions.getExtension<PythonEnvironmentApi | undefined>('ms-python.vscode-python-envs');
        const pyenvApi = pythonEnvsExtension?.isActive ? pythonEnvsExtension.exports : undefined;
        if (pyenvApi) {
            if (!this.pyenvApi) {
                this.pyenvApi = pyenvApi;
                this.disposables.push(
                    this.pyenvApi.onDidChangeEnvironment(() => this.activatePythonEnv()),
                    this.pyenvApi.onDidChangeEnvironmentVariables(() => this.activatePythonEnv()),
                );
                await this.activatePythonEnv();
            }
        } else {
            this.dispose();
        }
    }

    private async activatePythonEnv() {
        const scope = this.effectiveScope();
        this.pyenv = await this.pyenvApi?.getEnvironment(scope);
        this.pyenvVars = await this.pyenvApi?.getEnvironmentVariables(scope);
        this.scopeResolved = this.pyenvApi !== undefined;
    }
}

class EnvironmentManagerImpl implements EnvironmentManager {
    private lastEnvVars: string | undefined;
    private lastInvalidEnvKeys: string | undefined;

    private pyEnvWrapper: Optional<PythonEnvironmentExtensionWrapper> = undefined;
    private context: vscode.ExtensionContext | undefined = undefined;
    private _vcpkgResults: VcpkgResults | undefined;
    private _activeScope: vscode.Uri | undefined;
    private scopeEverSet = false;

    private readonly envVarsChangeEmitter = new vscode.EventEmitter<void>();
    public readonly onDidChangeEnvVars = this.envVarsChangeEmitter.event;

    constructor(
        private readonly configurationProvider: ConfigurationProvider,
        private readonly vcpkgManager?: VcpkgManager,
    ) {
    }

    public get vcpkgResults(): VcpkgResults | undefined {
        return this._vcpkgResults;
    }

    public get activeScope(): vscode.Uri | undefined {
        return this._activeScope;
    }

    public async setActiveScope(folder: vscode.Uri | undefined): Promise<void> {
        const changed = !pathsEqual(this._activeScope?.fsPath, folder?.fsPath);
        // The pristine first assignment is not an environment change: nothing has
        // consumed another scope's environment yet.
        const notify = changed && this.scopeEverSet;
        this._activeScope = folder;
        this.scopeEverSet = this.scopeEverSet || folder !== undefined;
        await this.pyEnvWrapper?.setScope(folder);
        if (changed && this.context) {
            this.updateEnvironmentSafe(this.context);
        }
        if (notify) {
            this.envVarsChangeEmitter.fire();
        }
    }

    public async activate(context: vscode.ExtensionContext): Promise<void> {
        this.context = context;

        this.pyEnvWrapper = new PythonEnvironmentExtensionWrapper();
        await this.pyEnvWrapper.activate(context);

        this._vcpkgResults = this.vcpkgManager?.results;
        const resultsSubscription = this.vcpkgManager?.onDidChangeResults(results => {
            this._vcpkgResults = results;
            this.envVarsChangeEmitter.fire();
        });
        if (resultsSubscription) {
            context.subscriptions.push(resultsSubscription);
        }

        context.subscriptions.push(
            vscode.extensions.onDidChange(() => this.updateEnvironmentSafe(context)),
            this.envVarsChangeEmitter,
        );

        this.configurationProvider.onChangeConfiguration(
            () => this.updateEnvironmentSafe(context),
            CONFIG_ENVIRONMENT_VARIABLES,
        );
        this.updateEnvironmentSafe(context);
        setPackRootEnvironment(() => this.getEnvironmentVariables());
        context.subscriptions.push({ dispose: () => setPackRootEnvironment(() => process.env) });
    }

    public augmentEnv(env: Environment | undefined): Environment {
        env = env ?? new EnvironmentImpl();

        // Activated tool contributions first: Python and collection mutations stay ahead of them.
        this.applyVcpkgContributions(env);
        this.pyEnvWrapper?.augmentEnv(env);
        this.context?.environmentVariableCollection.forEach((variable, mutator) => {
            env = env!.applyMutator(variable, mutator);
        });

        return env;
    }

    private applyVcpkgContributions(env: Environment): void {
        const results = this._vcpkgResults;
        if (!results) {
            return;
        }
        for (const [name, value] of Object.entries(results.variables)) {
            if (name.toLowerCase() === 'path') {
                continue;
            }
            env.applyMutator(name, {
                type: vscode.EnvironmentVariableMutatorType.Replace,
                value,
                options: { applyAtProcessCreation: true },
            });
        }
        // Prepend only the activated path entries that are not already present:
        // the Environment Manager extension may also propagate them implicitly.
        const vars = env.vars;
        const pathKey = Object.keys(vars).find(key => key.toLowerCase() === 'path') ?? DEFAULT_PATH_VAR;
        const present = new Set((vars[pathKey] ?? '').split(path.delimiter).filter(Boolean)
            .map(entry => EnvironmentManagerImpl.normalizePathEntry(entry)));
        const missing = (results.paths.PATH ?? [])
            .filter(entry => !present.has(EnvironmentManagerImpl.normalizePathEntry(entry)));
        if (missing.length) {
            env.applyMutator(pathKey, {
                type: vscode.EnvironmentVariableMutatorType.Prepend,
                value: missing.join(path.delimiter) + path.delimiter,
                options: { applyAtProcessCreation: true },
            });
        }
    }

    private static normalizePathEntry(entry: string): string {
        const normalized = path.normalize(entry.trim());
        return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    }

    public async resolveEnvironment(baseEnv?: NodeJS.ProcessEnv): Promise<Environment> {
        await this.waitForToolActivation(TOOL_ACTIVATION_TIMEOUT_MS);
        return this.augmentEnv(new EnvironmentImpl(baseEnv));
    }

    public async waitForToolActivation(ceilingMs?: number): Promise<void> {
        try {
            await this.vcpkgManager?.awaitActivation(ceilingMs, this._activeScope);
        } catch (error) {
            console.warn('Proceeding without completed tool activation:', this.getErrorMessage(error));
        }
    }

    public getEnvironmentVariables(): NodeJS.ProcessEnv {
        return this.augmentEnv(new EnvironmentImpl(process.env)).vars;
    }

    public getConfiguredEnvironmentVariables(): NodeJS.ProcessEnv {
        const configuredEnv = this.configurationProvider.getConfigVariableOrDefault<NodeJS.ProcessEnv>(
            CONFIG_ENVIRONMENT_VARIABLES, {}, undefined, this._activeScope);
        const { validEnv } = this.partitionConfiguredEnvironment(configuredEnv);
        return new EnvironmentImpl(validEnv, process.env).vars;
    }

    private updateEnvironment(context: vscode.ExtensionContext) {
        const configuredEnv = this.configurationProvider.getConfigVariableOrDefault<NodeJS.ProcessEnv>(
            CONFIG_ENVIRONMENT_VARIABLES, {}, undefined, this._activeScope);
        const { validEnv, invalidKeys } = this.partitionConfiguredEnvironment(configuredEnv);
        this.notifyOnInvalidKeys(invalidKeys);

        const envSettings = new Environment(validEnv, process.env);

        // append embedded CMSIS Toolbox to PATH
        const cmsisToolboxBin = path.join(getCmsisToolboxRoot(envSettings.vars), 'bin');
        envSettings.applyMutator(DEFAULT_PATH_VAR, {
            type: vscode.EnvironmentVariableMutatorType.Append,
            value: `${path.delimiter}${cmsisToolboxBin}`,
            options: { applyAtProcessCreation: true },
        });

        // prepend embedded pyOCD for CMSIS Debugger Extension to PATH
        const debuggerExtension = vscode.extensions.getExtension<void>(CMSIS_DEBUGGER_EXTENSION_ID);
        if (debuggerExtension?.extensionPath) {
            const pyocdPath = path.join(debuggerExtension.extensionPath, 'tools', 'pyocd');
            envSettings.applyMutator(DEFAULT_PATH_VAR, {
                type: vscode.EnvironmentVariableMutatorType.Prepend,
                value: `${pyocdPath}${path.delimiter}`,
                options: { applyAtProcessCreation: true },
            });
        }

        const vars = envSettings.vars;
        const currentEnvVars = JSON.stringify(
            Object.entries(vars)
                .filter(([, v]) => v !== undefined)
                .sort(([a], [b]) => a.localeCompare(b)),
        );
        if (currentEnvVars === this.lastEnvVars) {
            return;
        }

        context.environmentVariableCollection.clear();
        for (const [key, value] of Object.entries(envSettings.vars)) {
            if (value !== undefined) {
                if (key.toLocaleLowerCase() === 'path') {
                    context.environmentVariableCollection.prepend(DEFAULT_PATH_VAR, `${value}${path.delimiter}`);
                } else {
                    context.environmentVariableCollection.replace(key, value);
                }
            }
        }
        this.lastEnvVars = currentEnvVars;
        this.envVarsChangeEmitter.fire();
    }

    private updateEnvironmentSafe(context: vscode.ExtensionContext): void {
        try {
            this.updateEnvironment(context);
        } catch (error) {
            const details = this.getErrorMessage(error);
            console.error('Failed to apply environment variable settings', error);
            void this.showConfigurationErrorMessage(details);
        }
    }

    private partitionConfiguredEnvironment(configuredEnv: NodeJS.ProcessEnv): { validEnv: NodeJS.ProcessEnv; invalidKeys: string[] } {
        const validEnv: NodeJS.ProcessEnv = {};
        const invalidKeys: string[] = [];

        for (const [key, value] of Object.entries(configuredEnv)) {
            if (ENV_VAR_NAME_REGEX.test(key)) {
                validEnv[key] = value;
            } else {
                invalidKeys.push(key);
            }
        }

        return { validEnv, invalidKeys };
    }

    private notifyOnInvalidKeys(invalidKeys: string[]): void {
        const serialized = JSON.stringify(invalidKeys.slice().sort());
        if (serialized === this.lastInvalidEnvKeys) {
            return;
        }

        this.lastInvalidEnvKeys = serialized;
        if (!invalidKeys.length) {
            return;
        }

        const display = invalidKeys.map(key => key.length > 0 ? `'${key}'` : '<empty>').join(', ');
        console.warn(`Ignored invalid environment variable name(s) in ${ENV_VAR_SETTINGS_NAME}: ${display}`);
    }

    private async showConfigurationErrorMessage(details: string): Promise<void> {
        const message = `Failed to apply ${ENV_VAR_SETTINGS_NAME}: ${details}`;
        const selection = await vscode.window.showErrorMessage(message, OPEN_SETTINGS_ACTION);
        if (selection === OPEN_SETTINGS_ACTION) {
            await vscode.commands.executeCommand(OPEN_ENV_VAR_SETTINGS_COMMAND_ID, ENV_VAR_SETTINGS_NAME);
        }
    }

    private getErrorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}

export const EnvironmentManager = constructor<typeof EnvironmentManagerImpl, EnvironmentManager>(EnvironmentManagerImpl);
export const Environment = constructor<typeof EnvironmentImpl, Environment>(EnvironmentImpl);
