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

import { CONFIG_ACTIVATE_WORKSPACE, CONFIG_VCPKG_FILENAME, DEFAULT_ACTIVATE_WORKSPACE, DEFAULT_VCPKG_FILENAME, VcpkgManager } from './vcpkg-manager';
import { vcpkgApiFactory } from './vcpkg-manager.factories';
import { when } from 'jest-when';
import { ActiveTool, VcpkgResults } from '@arm-software/vscode-environment-manager';

jest.mock('vscode');

function workspaceConfigurationMockFactory() {
    return {
        get: jest.fn(),
        has: jest.fn(),
        inspect: jest.fn(),
        update: jest.fn(),
    };
}

describe('VcpkgManager', () => {

    describe('acquireDefaultToolsetMdk', () => {

        it('skip installation if environment manager extension not available', async () => {
            const vcpkgManager = new VcpkgManager();

            const acquire = vcpkgManager.acquireDefaultToolsetMdk();

            await expect(acquire).rejects.toBeDefined();
        });

        it('installs all default MDK tools', async () => {
            const apiMock = vcpkgApiFactory();
            const vcpkgManager = new VcpkgManager(apiMock);

            await vcpkgManager.acquireDefaultToolsetMdk();

            expect(apiMock.acquirePackages).toHaveBeenCalledTimes(1);
        });
    });

    describe('awaitActivation', () => {

        const findFilesMock = vscode.workspace.findFiles as jest.Mock;
        const getConfigurationMock = vscode.workspace.getConfiguration as jest.Mock;

        let wsConfigMock: jest.Mocked<vscode.WorkspaceConfiguration>;

        beforeEach(() => {
            findFilesMock.mockReset();

            wsConfigMock = workspaceConfigurationMockFactory();

            when(wsConfigMock.get)
                .calledWith(CONFIG_ACTIVATE_WORKSPACE, undefined)
                .mockReturnValue(DEFAULT_ACTIVATE_WORKSPACE);

            when(wsConfigMock.get)
                .calledWith(CONFIG_VCPKG_FILENAME, expect.any)
                .mockReturnValue(DEFAULT_VCPKG_FILENAME);

            getConfigurationMock.mockReset();
            getConfigurationMock.mockReturnValue(wsConfigMock);
        });

        it('skip if environment manager extension not available', async () => {
            const vcpkgManager = new VcpkgManager();

            const activation = vcpkgManager.awaitActivation();

            await expect(activation).rejects.toBeDefined();
        });

        it('skip if activation on workspace load is disabled', async () => {
            const apiMock = vcpkgApiFactory();
            const vcpkgManager = new VcpkgManager(apiMock);

            when(wsConfigMock.get)
                .calledWith(CONFIG_ACTIVATE_WORKSPACE, undefined)
                .mockReturnValue(false);

            const activation = vcpkgManager.awaitActivation();

            await expect(activation).rejects.toBeDefined();
            expect(apiMock.activate).not.toHaveBeenCalled();
        });

        it('skip if workspace does not contain config file', async () => {
            const apiMock = vcpkgApiFactory();
            const vcpkgManager = new VcpkgManager(apiMock);

            findFilesMock.mockResolvedValue([]);

            const activation = vcpkgManager.awaitActivation();

            await expect(activation).rejects.toBeDefined();
            expect(apiMock.activate).not.toHaveBeenCalled();
        });

        it('awaits activation', async () => {
            const configFileMock = jest.fn();
            findFilesMock.mockResolvedValue([configFileMock]);

            const apiMock = vcpkgApiFactory();
            const vcpkgManager = new VcpkgManager(apiMock);

            const disposeMock = jest.fn();
            const failureDisposeMock = jest.fn();
            apiMock.onDidFailActivation.mockReturnValue({ dispose: failureDisposeMock });
            apiMock.getActiveTools.mockReturnValue([]);
            apiMock.onDidActivate.mockImplementation((listener) => {
                return jest.mocked<vscode.Disposable & { timeout: NodeJS.Timeout }>({
                    timeout: setTimeout(() => listener({} as VcpkgResults), 500),
                    dispose: disposeMock,
                });
            });

            const activation = vcpkgManager.awaitActivation();

            await expect(activation).resolves.toBeUndefined();

            expect(disposeMock).toHaveBeenCalledTimes(1);
            expect(failureDisposeMock).toHaveBeenCalledTimes(1);
        });

        it('pass if activation already done', async () => {
            const configFileMock = jest.fn();
            findFilesMock.mockResolvedValue([configFileMock]);

            const apiMock = vcpkgApiFactory();
            const vcpkgManager = new VcpkgManager(apiMock);

            const disposeMock = jest.fn();
            apiMock.getActiveTools.mockReturnValue([{} as ActiveTool]);
            apiMock.onDidActivate.mockImplementation((listener) => {
                return jest.mocked<vscode.Disposable & { timeout: NodeJS.Timeout }>({
                    timeout: setTimeout(() => listener({} as VcpkgResults), 500),
                    dispose: disposeMock,
                });
            });

            await vcpkgManager.awaitActivation();

            // the results relay subscribes once; no additional wait subscription is needed
            expect(apiMock.onDidActivate).toHaveBeenCalledTimes(1);
        });

        it('rejects a bounded wait on timeout while the activation continues', async () => {
            jest.useFakeTimers();
            try {
                findFilesMock.mockResolvedValue([vscode.Uri.file('/workspace/vcpkg-configuration.json')]);
                const apiMock = vcpkgApiFactory();
                apiMock.getActiveTools.mockReturnValue([]);
                apiMock.isActivating.mockReturnValue(true);
                let activationListener: ((results: VcpkgResults) => void) | undefined;
                apiMock.onDidActivate.mockImplementation(listener => {
                    activationListener = listener;
                    return { dispose: jest.fn() };
                });
                apiMock.onDidFailActivation.mockReturnValue({ dispose: jest.fn() });
                const vcpkgManager = new VcpkgManager(apiMock);

                const outcome = jest.fn();
                vcpkgManager.awaitActivation(1000).catch(outcome);
                await jest.advanceTimersByTimeAsync(999);
                expect(outcome).not.toHaveBeenCalled();
                await jest.advanceTimersByTimeAsync(1);
                expect(outcome).toHaveBeenCalledWith(
                    expect.objectContaining({ message: expect.stringContaining('did not complete within 1000ms') }));

                // the underlying activation continues and completes later waits
                const unbounded = vcpkgManager.awaitActivation();
                activationListener?.({} as VcpkgResults);
                await expect(unbounded).resolves.toBeUndefined();
                await expect(vcpkgManager.awaitActivation(1)).resolves.toBeUndefined();
            } finally {
                jest.useRealTimers();
            }
        });

        it('requires a new activation wait after the environment deactivates', async () => {
            findFilesMock.mockResolvedValue([vscode.Uri.file('/workspace/vcpkg-configuration.json')]);
            const apiMock = vcpkgApiFactory();
            let deactivationListener: (() => void) | undefined;
            apiMock.onDidDeactivate.mockImplementation(listener => {
                deactivationListener = listener;
                return { dispose: jest.fn() };
            });
            apiMock.getActiveTools.mockReturnValue([{} as ActiveTool]);
            const vcpkgManager = new VcpkgManager(apiMock);

            await vcpkgManager.awaitActivation();
            expect(deactivationListener).toBeDefined();

            deactivationListener?.();
            // the next wait must observe activation again instead of the stale completed state
            apiMock.getActiveTools.mockReturnValue([]);
            apiMock.onDidActivate.mockImplementation(listener => {
                queueMicrotask(() => listener({} as VcpkgResults));
                return { dispose: jest.fn() };
            });
            apiMock.onDidFailActivation.mockReturnValue({ dispose: jest.fn() });

            await expect(vcpkgManager.awaitActivation()).resolves.toBeUndefined();
            // results relay plus the renewed activation wait
            expect(apiMock.onDidActivate).toHaveBeenCalledTimes(2);
        });

        it('relays activation results and clears them on deactivation', async () => {
            findFilesMock.mockResolvedValue([vscode.Uri.file('/workspace/vcpkg-configuration.json')]);
            const apiMock = vcpkgApiFactory();
            const activateEmitter = new vscode.EventEmitter<VcpkgResults>();
            const deactivateEmitter = new vscode.EventEmitter<void>();
            apiMock.onDidActivate.mockImplementation(activateEmitter.event);
            apiMock.onDidDeactivate.mockImplementation(deactivateEmitter.event);
            apiMock.getActiveTools.mockReturnValue([{} as ActiveTool]);
            const vcpkgManager = new VcpkgManager(apiMock);
            const changes: (VcpkgResults | undefined)[] = [];
            vcpkgManager.onDidChangeResults(results => changes.push(results));

            expect(vcpkgManager.results).toBeUndefined();
            await vcpkgManager.awaitActivation();

            const results: VcpkgResults = { version: 1, variables: {}, paths: { PATH: [] }, tools: {} };
            activateEmitter.fire(results);
            expect(vcpkgManager.results).toBe(results);

            deactivateEmitter.fire();
            expect(vcpkgManager.results).toBeUndefined();
            expect(changes).toEqual([results, undefined]);
        });

        it('scopes the configuration lookup to the owning folder and settles on activation', async () => {
            const folderB = vscode.Uri.file('/workspaces/B');
            findFilesMock.mockResolvedValue([vscode.Uri.file('/workspaces/B/examples/Blinky/vcpkg-configuration.json')]);
            const apiMock = vcpkgApiFactory();
            apiMock.getActiveTools.mockReturnValue([]);
            apiMock.isActivating.mockReturnValue(true);
            let activationListener: ((results: VcpkgResults) => void) | undefined;
            apiMock.onDidActivate.mockImplementation(listener => {
                activationListener = listener;
                return { dispose: jest.fn() };
            });
            apiMock.onDidFailActivation.mockReturnValue({ dispose: jest.fn() });
            const vcpkgManager = new VcpkgManager(apiMock);

            const wait = vcpkgManager.awaitActivation(undefined, folderB);
            await new Promise(resolve => setTimeout(resolve, 0));
            // nested solution configurations within the folder are found
            expect(findFilesMock.mock.calls[0][0]).toEqual(
                expect.objectContaining({ base: folderB, pattern: '**/vcpkg-configuration.json' }));
            // the settle is passive: no explicit re-activation is triggered
            expect(apiMock.activate).not.toHaveBeenCalled();

            activationListener?.({} as VcpkgResults);
            await expect(wait).resolves.toBeUndefined();
            // per-folder completion is cached
            await expect(vcpkgManager.awaitActivation(undefined, folderB)).resolves.toBeUndefined();
        });

        it('rejects a scoped wait when the folder has no environment configuration', async () => {
            findFilesMock.mockResolvedValue([]);
            const apiMock = vcpkgApiFactory();
            const vcpkgManager = new VcpkgManager(apiMock);

            await expect(vcpkgManager.awaitActivation(undefined, vscode.Uri.file('/workspaces/C')))
                .rejects.toMatch('does not contain an environment configuration');
            expect(apiMock.activate).not.toHaveBeenCalled();
        });

        it.each([false, true])('settles after an activation failure while preserving automatic retry (success: %s)', async retrySucceeds => {
            jest.useFakeTimers();
            const success = new vscode.EventEmitter<VcpkgResults>();
            const failure = new vscode.EventEmitter<vscode.Uri>();
            try {
                findFilesMock.mockResolvedValue([vscode.Uri.file('/workspace/vcpkg-configuration.json')]);
                const apiMock = vcpkgApiFactory();
                apiMock.getActiveTools.mockReturnValue([]);
                // Activation may still be waiting for workspace consent.
                apiMock.isActivating.mockReturnValue(false);
                apiMock.onDidActivate.mockImplementation(success.event);
                apiMock.onDidFailActivation.mockImplementation(failure.event);
                const vcpkgManager = new VcpkgManager(apiMock);
                const outcome = jest.fn();
                const activation = vcpkgManager.awaitActivation();
                void activation.then(() => outcome('success'), () => outcome('failure'));
                await jest.advanceTimersByTimeAsync(0);
                expect(outcome).not.toHaveBeenCalled();

                // Environment Manager reports failure before starting its registry update and retry.
                apiMock.isActivating.mockReturnValue(false);
                failure.fire(vscode.Uri.file('/workspace/vcpkg-configuration.json'));
                apiMock.isActivating.mockReturnValue(true);
                await jest.advanceTimersByTimeAsync(500);
                expect(outcome).not.toHaveBeenCalled();

                apiMock.isActivating.mockReturnValue(false);
                if (retrySucceeds) {
                    success.fire({} as VcpkgResults);
                }
                // A failed registry update ends activation without another activation event.
                await jest.advanceTimersByTimeAsync(100);
                expect(outcome).toHaveBeenCalledTimes(1);
                expect(outcome).toHaveBeenCalledWith(retrySucceeds ? 'success' : 'failure');
                expect(jest.getTimerCount()).toBe(0);
            } finally {
                success.dispose();
                failure.dispose();
                jest.useRealTimers();
            }
        });

        it('returns without checking again after activation completed', async () => {
            const configFileMock = jest.fn();
            findFilesMock.mockResolvedValue([configFileMock]);

            const apiMock = vcpkgApiFactory();
            apiMock.getActiveTools.mockReturnValue([{} as ActiveTool]);
            const vcpkgManager = new VcpkgManager(apiMock);

            await vcpkgManager.awaitActivation();
            await vcpkgManager.awaitActivation();

            expect(findFilesMock).toHaveBeenCalledTimes(1);
            expect(apiMock.getActiveTools).toHaveBeenCalledTimes(1);
        });

        it('retains terminal failure for later waits and allows a new activation attempt', async () => {
            jest.useFakeTimers();
            const success = new vscode.EventEmitter<VcpkgResults>();
            const failure = new vscode.EventEmitter<vscode.Uri>();
            try {
                findFilesMock.mockResolvedValue([vscode.Uri.file('/workspace/vcpkg-configuration.json')]);
                const apiMock = vcpkgApiFactory();
                apiMock.getActiveTools.mockReturnValue([]);
                apiMock.isActivating.mockReturnValue(true);
                apiMock.onDidActivate.mockImplementation(success.event);
                apiMock.onDidFailActivation.mockImplementation(failure.event);
                const vcpkgManager = new VcpkgManager(apiMock);
                const rejected = jest.fn();
                void vcpkgManager.awaitActivation().catch(rejected);
                await jest.advanceTimersByTimeAsync(0);

                apiMock.isActivating.mockReturnValue(false);
                failure.fire(vscode.Uri.file('/workspace/vcpkg-configuration.json'));
                await jest.advanceTimersByTimeAsync(100);
                expect(rejected).toHaveBeenCalledTimes(1);
                expect(rejected).toHaveBeenLastCalledWith(new Error('Environment activation failed'));

                // No further events arrive while Environment Manager remains idle.
                void vcpkgManager.awaitActivation().catch(rejected);
                await jest.advanceTimersByTimeAsync(0);
                expect(rejected).toHaveBeenCalledTimes(2);
                expect(rejected).toHaveBeenLastCalledWith(new Error('Environment activation failed'));

                apiMock.isActivating.mockReturnValue(true);
                const resolved = jest.fn();
                const retry = vcpkgManager.awaitActivation();
                void retry.then(resolved, rejected);
                await jest.advanceTimersByTimeAsync(0);
                expect(resolved).not.toHaveBeenCalled();
                expect(rejected).toHaveBeenCalledTimes(2);

                apiMock.isActivating.mockReturnValue(false);
                success.fire({} as VcpkgResults);
                await expect(retry).resolves.toBeUndefined();
                expect(jest.getTimerCount()).toBe(0);
            } finally {
                success.dispose();
                failure.dispose();
                jest.useRealTimers();
            }
        });

        it('shares an activation wait between concurrent calls', async () => {
            const configFileMock = jest.fn();
            findFilesMock.mockResolvedValue([configFileMock]);

            const apiMock = vcpkgApiFactory();
            apiMock.onDidFailActivation.mockReturnValue({ dispose: jest.fn() });
            apiMock.getActiveTools.mockReturnValue([]);
            let listenerRegistered: () => void;
            const listenerRegistration = new Promise<void>((resolve) => {
                listenerRegistered = resolve;
            });
            const listeners: Array<() => void> = [];
            apiMock.onDidActivate.mockImplementation((listener) => {
                listeners.push(() => listener({} as VcpkgResults));
                if (listeners.length === 2) {
                    // results relay plus the single shared wait subscription
                    listenerRegistered();
                }
                return { dispose: jest.fn() };
            });
            const vcpkgManager = new VcpkgManager(apiMock);

            const firstActivation = vcpkgManager.awaitActivation();
            const secondActivation = vcpkgManager.awaitActivation();
            await listenerRegistration;
            listeners.forEach(fire => fire());

            await expect(Promise.all([firstActivation, secondActivation])).resolves.toBeDefined();
            expect(firstActivation).toBe(secondActivation);
            expect(apiMock.onDidActivate).toHaveBeenCalledTimes(2);
        });
    });

});
