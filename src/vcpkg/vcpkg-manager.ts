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

import * as vscode from 'vscode';
import { VcpkgManager as VcpkgManagerExtension, EnvironmentManagerExtension, VcpkgResults } from '@arm-software/vscode-environment-manager';
import * as dependencies from './default-tools-dependencies';

const EXTENSION_PACKAGE_NAME = 'environment-manager';
const EXTENSION_ID = `arm.${EXTENSION_PACKAGE_NAME}`;
export const CONFIG_ACTIVATE_WORKSPACE = 'activateOnWorkspaceOpen';
export const DEFAULT_ACTIVATE_WORKSPACE = true;
export const CONFIG_VCPKG_FILENAME = 'configurationFilename';
export const DEFAULT_VCPKG_FILENAME = 'vcpkg-configuration.json';

export interface VcpkgManager {
    acquireDefaultToolsetMdk(): Promise<void>;
    /**
     * Waits for workspace tool activation to settle.
     * @param timeoutMs Optional bound for this wait; the underlying activation
     * continues and later calls can still observe its completion.
     * @param scope Optional owning workspace folder: the wait then keys on that
     * folder's environment instead of any window-wide activation.
     */
    awaitActivation(timeoutMs?: number, scope?: vscode.Uri): Promise<void>;
    /** Latest activation results; undefined before activation and after deactivation. */
    readonly results: VcpkgResults | undefined;
    /** Fires with new activation results, and with undefined on deactivation. */
    readonly onDidChangeResults: vscode.Event<VcpkgResults | undefined>;
}

class VcpkgManagerImpl implements VcpkgManager {

    private readonly completedScopes = new Set<string>();
    private readonly activationPromises = new Map<string, Promise<void>>();
    private activationError: Error | undefined;
    private apiEventsSubscribed = false;
    private latestResults: VcpkgResults | undefined;
    private readonly resultsEmitter = new vscode.EventEmitter<VcpkgResults | undefined>();
    public readonly onDidChangeResults = this.resultsEmitter.event;

    constructor(
        private vcpkgApi?: VcpkgManagerExtension,
    ) {
    }

    public get results(): VcpkgResults | undefined {
        return this.latestResults;
    }

    private async getApi(): Promise<VcpkgManagerExtension> {
        if (this.vcpkgApi == undefined) {
            const environmentManagerExtension =
                vscode.extensions.getExtension<EnvironmentManagerExtension>(EXTENSION_ID);

            if (environmentManagerExtension) {
                this.vcpkgApi = await environmentManagerExtension.activate().then(ext => ext.getApi(2).packages);
            }
        }
        if (this.vcpkgApi !== undefined) {
            this.subscribeApiEvents(this.vcpkgApi);
            return this.vcpkgApi;
        }
        return Promise.reject('Arm Environment Manager extension not available');
    }

    private subscribeApiEvents(api: VcpkgManagerExtension): void {
        if (this.apiEventsSubscribed) {
            return;
        }
        this.apiEventsSubscribed = true;
        api.onDidActivate(results => {
            this.latestResults = results;
            this.resultsEmitter.fire(results);
        });
        api.onDidDeactivate(() => {
            // A deactivated environment must be awaited again before tools are used.
            this.completedScopes.clear();
            this.activationError = undefined;
            this.latestResults = undefined;
            this.resultsEmitter.fire(undefined);
        });
    }

    public async acquireDefaultToolsetMdk() {
        const pkgs = Object.values(dependencies);
        await this.getApi().then(a => a.acquirePackages(pkgs));
    }

    protected doesActivateWorkspace() {
        return vscode.workspace.getConfiguration(EXTENSION_PACKAGE_NAME).get<boolean>(CONFIG_ACTIVATE_WORKSPACE) ?? DEFAULT_ACTIVATE_WORKSPACE;
    }

    protected async getWorkspaceVcpkgConfig(scope?: vscode.Uri) {
        const configFileName = vscode.workspace.getConfiguration(EXTENSION_PACKAGE_NAME).get<string>(CONFIG_VCPKG_FILENAME) ?? DEFAULT_VCPKG_FILENAME;
        // Scoped lookups also match nested solution configurations within the folder.
        const configFiles = await vscode.workspace.findFiles(
            scope ? new vscode.RelativePattern(scope, `**/${configFileName}`) : configFileName, undefined, 1);
        return configFiles.at(0);
    }

    public awaitActivation(timeoutMs?: number, scope?: vscode.Uri): Promise<void> {
        const scopeKey = scope?.fsPath ?? '';
        if (this.completedScopes.has(scopeKey)) {
            return Promise.resolve();
        }
        let pending = this.activationPromises.get(scopeKey);
        if (!pending) {
            pending = this.waitForActivation(scope)
                .then(() => {
                    this.completedScopes.add(scopeKey);
                })
                .finally(() => {
                    this.activationPromises.delete(scopeKey);
                });
            this.activationPromises.set(scopeKey, pending);
        }
        return timeoutMs === undefined
            ? pending
            : VcpkgManagerImpl.withTimeout(pending, timeoutMs);
    }

    private static withTimeout(activation: Promise<void>, timeoutMs: number): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error(`Tool activation did not complete within ${timeoutMs}ms`)),
                timeoutMs,
            );
            activation.then(
                () => {
                    clearTimeout(timer);
                    resolve();
                },
                error => {
                    clearTimeout(timer);
                    reject(error);
                },
            );
        });
    }

    private async waitForActivation(scope?: vscode.Uri): Promise<void> {
        if (!this.doesActivateWorkspace()) {
            return Promise.reject('Activation on workspace open is disabled');
        }
        // The configuration presence check is folder-scoped; the settle below stays
        // window-wide because the Environment Manager API does not attribute
        // activation state to folders.
        const configFile = await this.getWorkspaceVcpkgConfig(scope);
        if (configFile === undefined) {
            return Promise.reject(scope
                ? `Workspace folder '${scope.fsPath}' does not contain an environment configuration`
                : 'Workspace does not contain an environment configuration');
        }
        const api = await this.getApi();
        if (api.getActiveTools().length > 0) {
            return;
        }
        if (this.activationError && !api.isActivating()) {
            throw this.activationError;
        }
        this.activationError = undefined;
        await new Promise<void>((resolve, reject) => {
            let failureCheck: ReturnType<typeof setInterval> | undefined;
            const dispose = () => {
                activationEvent.dispose();
                failureEvent.dispose();
                clearInterval(failureCheck);
            };
            const activationEvent = api.onDidActivate(() => {
                dispose();
                resolve();
            });
            const failureEvent = api.onDidFailActivation(() => {
                // Environment Manager may update registries and retry after this event.
                // A failed registry update emits no further activation event.
                failureCheck ??= setInterval(() => {
                    if (!api.isActivating()) {
                        dispose();
                        this.activationError = new Error('Environment activation failed');
                        reject(this.activationError);
                    }
                }, 100);
            });
        });
    }
}

interface VcpkgManagerConstructor {
    new (vcpkgApi?: VcpkgManagerExtension): VcpkgManager;
}

export const VcpkgManager: VcpkgManagerConstructor = VcpkgManagerImpl;
