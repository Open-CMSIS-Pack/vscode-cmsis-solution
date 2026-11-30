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
     */
    awaitActivation(timeoutMs?: number): Promise<void>;
    /** Latest activation results; undefined before activation and after deactivation. */
    readonly results: VcpkgResults | undefined;
    /** Fires with new activation results, and with undefined on deactivation. */
    readonly onDidChangeResults: vscode.Event<VcpkgResults | undefined>;
}

class VcpkgManagerImpl implements VcpkgManager {

    private activationComplete = false;
    private activationError: Error | undefined;
    private activationPromise: Promise<void> | undefined;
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
            this.activationComplete = false;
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

    protected async getWorkspaceVcpkgConfig() {
        const configFileName = vscode.workspace.getConfiguration(EXTENSION_PACKAGE_NAME).get<string>(CONFIG_VCPKG_FILENAME) ?? DEFAULT_VCPKG_FILENAME;
        const configFiles = await vscode.workspace.findFiles(configFileName, undefined, 1);
        return configFiles.at(0);
    }

    public awaitActivation(timeoutMs?: number): Promise<void> {
        if (this.activationComplete) {
            return Promise.resolve();
        }
        this.activationPromise ??= this.waitForActivation()
            .then(() => {
                this.activationComplete = true;
            })
            .finally(() => {
                this.activationPromise = undefined;
            });
        return timeoutMs === undefined
            ? this.activationPromise
            : VcpkgManagerImpl.withTimeout(this.activationPromise, timeoutMs);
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

    private async waitForActivation(): Promise<void> {
        if (!this.doesActivateWorkspace()) {
            return Promise.reject('Activation on workspace open is disabled');
        }
        const configFile = await this.getWorkspaceVcpkgConfig();
        if (configFile === undefined) {
            return Promise.reject('Workspace does not contain an environment configuration');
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
