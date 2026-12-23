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

import { CsolutionApiV2 } from './csolution-api-v2';
import type * as vscode from 'vscode';

/** API V3 retains the existing V2 operations, with build and managed pyOCD result capture. */
export interface CsolutionApiV3 extends CsolutionApiV2 {
    dispose(): void;
    /** Read hardware documents or use { solution: 'active' } for the active solution's local documents. Omit target for the loaded active target. */
    getDocuments(target?: CsolutionApiV3.DocumentTarget): Promise<CsolutionApiV3.DocumentInfo[]>;
    /** Register a URL or copy a local file. An explicit add takes ownership of an existing entry. */
    addDocument(parent: CsolutionApiV3.DocumentParent, source: string, options?: CsolutionApiV3.AddDocumentOptions): Promise<CsolutionApiV3.DocumentInfo>;
    /** Download a PDF, reusing an existing copy unless overwrite is set. Concurrent calls share the transfer. */
    downloadDocument(document: CsolutionApiV3.DocumentKey, options?: CsolutionApiV3.DownloadOptions): Promise<CsolutionApiV3.DocumentInfo>;
    /** Record a request. By default wait for the imported copy and reject with cancelled on dismissal. */
    requestDocument(document: CsolutionApiV3.DocumentKey, request: CsolutionApiV3.DocumentRequest): Promise<CsolutionApiV3.DocumentInfo>;
    /** Associate a local file with a URL. Omit localPath to select the file interactively. */
    importDocument(document: CsolutionApiV3.DocumentKey, localPath?: string, options?: { overwrite?: boolean }): Promise<CsolutionApiV3.DocumentInfo>;
    /** Remove the managed copy and derived files. Returns false if there is no managed copy. */
    removeLocalCopy(document: CsolutionApiV3.DocumentKey): Promise<boolean>;
    /** Remove a user entry and its managed folder. Returns false for missing and catalog entries. */
    removeDocument(document: CsolutionApiV3.DocumentKey): Promise<boolean>;
    /** Clear the pending request, retaining the document. */
    clearDocumentRequest(document: CsolutionApiV3.DocumentKey): Promise<void>;
    readonly onDidChangeDocuments: vscode.Event<CsolutionApiV3.DocumentsChangeEvent>;
    /** Signals that the active solution's device, board or cores may have changed. */
    readonly onDidChangeActiveTarget: vscode.Event<void>;
    /** Load the program and start debugging with the active launch configuration. Resolves to true when VS Code starts the session, or false if it cannot start. */
    loadAndDebug(): Promise<boolean>;
    /** Connect the debugger to an existing target using the active attach configuration. Resolves to true when VS Code starts the attach session, or false if it cannot attach. */
    attachDebugger(): Promise<boolean>;
    /** Await captured output and completion of a CMSIS Solution task from any entry point. Repeated calls return the same promise. Rejects unknown executions, including builds from before capture was active. Results are retained while the execution handle remains reachable. */
    getBuildResult(execution: vscode.TaskExecution): Promise<CsolutionApiV3.BuildResult>;
    /** Latest completed build for the active loaded solution and target, including failures; undefined if none was observed. Excludes clean/setup tasks and does not wait for running builds. A recorded success does not establish that sources or artifacts are up to date. */
    getBuildResult(): Promise<CsolutionApiV3.BuildResult | undefined>;
    /**
     * Await a managed cmsis-csolution.pyocd execution named CMSIS Load or CMSIS Run,
     * including final shutdown output after terminal UI closure. Stopped tasks report 130.
     * Retains the latest 20 completed executions; rejects unknown, unsupported or evicted handles.
     * Repeated lookups return the same promise while retained. Already returned promises survive eviction.
     * Output retains the last 256 Ki UTF-16 code units, prefixed with
     * [Earlier pyOCD output truncated]\r\n if needed. Terminal forwarding is not truncated.
     * Captures warnings even on exit code 0. Forced termination cannot recover unflushed
     * output and may interrupt Windows helper forwarding. Results are in memory only.
     */
    getPyocdTaskResult(execution: vscode.TaskExecution): Promise<CsolutionApiV3.TaskResult>;
    /** Convert the loaded solution's active target without emitting conversion/configuration events. updateRte defaults to false. Rejects if no solution is loaded or an unexpected error occurs. */
    convertSolution(options?: { updateRte?: boolean }): Promise<CsolutionApiV3.ConvertResult>;
    /** Activate a solution file or directory in the current workspace using the existing command. */
    activateSolution(solutionPath: string): Promise<void>;
    /** Clear the active solution using the existing command. */
    deactivateSolution(): Promise<void>;
    /** Selected solution's absolute file path, or undefined if none is selected. */
    getSolutionFile(): Promise<string | undefined>;
    /** Available targets in the loaded solution, in declaration order, using <target-type>[@<target-set>]. Returns an empty array when no solution is loaded. */
    getTargets(): Promise<string[]>;
    /** Loaded solution's active target in the format <target-type>[@<target-set>], or an empty string. */
    getActiveTarget(): Promise<string>;
    /** Select an existing, case-sensitive active target in the format <target-type>[@<target-set>]. A bare target type selects its existing unnamed set. Persists selection and requests a refresh. Rejects invalid names, missing solutions and save/refresh failures. Does not wait for conversion to complete. */
    setActiveTarget(activeTarget: string): Promise<void>;
    /** Loaded solution's device name, or an empty string when unavailable. */
    getDeviceName(): Promise<string>;
    /** Loaded solution's board name, or an empty string when unavailable. */
    getBoardName(): Promise<string>;
    /** Loaded solution's device family pack ID, or an empty string when unavailable. */
    getDfpName(): Promise<string>;
    /** Loaded solution's board support pack ID, or an empty string when unavailable. */
    getBspName(): Promise<string>;
    /** Device family pack path with CMSIS_PACK_ROOT expanded, or '<not found>' when unavailable. */
    getDfpPath(): Promise<string>;
    /** Board support pack path with CMSIS_PACK_ROOT expanded, or '<not found>' when unavailable. */
    getBspPath(): Promise<string>;
    /** Current CMSIS pack root path; does not require a solution. */
    getPackRootPath(): Promise<string>;
    /** Loaded solution's cbuild-run file path, or an empty string when unavailable. Does not generate the file. */
    getCbuildRunFile(): Promise<string>;
    /** Active clangd context for the loaded solution, or undefined when no context is set or generateClangSetup is off. */
    getClangdContext(): Promise<CsolutionApiV3.ClangdContext | undefined>;
    /** Activate clangd information for a project file (*.cproject.yml, absolute or relative to the solution directory) in the loaded solution: write the setup, then run clangd.restart. Rejects when no solution is loaded, generateClangSetup is off, or projectFile does not match an active context. The promise does not wait for the language client or for the index. */
    setClangdContext(projectFile: string): Promise<void>;
    /** Return current VS Code window tools-environment YAML, waiting for an in-progress Arm Tools activation. No solution or output file is required. Multi-root workspaces share one environment, not isolated per-folder tools. Arm Tools owns activation and its prompts. */
    getToolsEnvironment(): Promise<string>;
    /** Exact debugger adapter names from debug-adapters.yml, in declaration order, excluding aliases. No solution required. Rejects if the catalog cannot be loaded. */
    getDebuggers(): Promise<string[]>;
    /** Registered toolchains in the resolved window environment, waiting for Arm Tools activation. No solution required; returns [] when none are registered. */
    getToolchains(): Promise<CsolutionApiV3.Toolchain[]>;
    /** Defaults to all: merge local index packs and installed RPC packs. Used and missing scopes require an explicit context in the loaded solution. Missing records preserve original requirements and origins. Catalog queries reject only when every source fails. */
    getPacks(options?: CsolutionApiV3.PackQuery): Promise<CsolutionApiV3.PackQueryResult>;
    /** Install without prompting. The caller must obtain user approval and pass approved: true; otherwise all results are cancelled. Returns one result per requested pack, in input order. */
    installPacks(options: { packs: string[]; approved: boolean }): Promise<CsolutionApiV3.PackInstallResult[]>;
}

export namespace CsolutionApiV3 {
    export interface DocumentTarget { device?: string; board?: string; cores?: string[]; solution?: 'active' }
    export type DocumentParent = { device: string } | { board: string } | { common: 'arm-docs' } | { solution: 'active' };
    export interface DocumentKey { parent: DocumentParent; name: string }
    export interface AddDocumentOptions { title?: string; category?: string; format?: 'pdf'; overwrite?: boolean }
    export interface DownloadOptions {
        overwrite?: boolean;
        /** Milliseconds for the complete transfer, including Arm metadata lookup. Defaults to 120000. */
        timeoutMs?: number;
        /** Maximum PDF size in bytes. Omit for unlimited size. */
        maxBytes?: number;
        onProgress?: (bytes: number, total?: number) => void;
    }
    export interface DocumentError {
        kind: 'login-required' | 'not-pdf' | 'html' | 'http' | 'network' | 'blocked' | 'too-large' | 'timeout' | 'cancelled' | 'missing-file' | 'exists' | 'unknown';
        detail?: string;
        url?: string;
        at?: string;
    }
    export interface DocumentFailure extends Error { readonly error: DocumentError }
    export interface DocumentRequest {
        by?: 'agent' | 'user';
        reason: string;
        error?: DocumentError;
        /** Set to false to return after saving the request without opening any UI. Defaults to true. */
        prompt?: boolean;
    }
    export interface DocumentInfo extends DocumentKey {
        title: string;
        category?: string;
        location: 'pack' | 'web' | 'link' | 'local';
        user: boolean;
        /** Absolute path of the existing local file, suitable for reading. */
        path?: string;
        /** Managed directory for the document and its derived files. */
        folder?: string;
        arm?: { id: string; version: string; resolvedVersion?: string; versionLabel?: string };
        requested?: { by: 'agent' | 'user'; reason: string; at: string };
        error?: DocumentError;
    }
    /** Omitted keys indicate that consumers should refresh the entire list. */
    export interface DocumentsChangeEvent { documents?: DocumentKey[] }

    export interface TaskResult {
        /** The exit code of pyOCD. The value is 130 for a stopped task; undefined if unavailable before capture starts. */
        exitCode?: number;
        /** The text that the task wrote to its terminal, in observed delivery order, subject to the documented tail limit and truncation notice. */
        output: string;
    }

    export interface BuildResult {
        /** Runner exit code, including negative toolbox error codes. Undefined for skipped tasks, cancellation without a nonzero code, or unavailable results. Only 0 means success. */
        exitCode?: number;
        /** Combined output as emitted to the terminal, including formatting and successful-build warnings. */
        output: string;
    }

    export interface ConvertResult {
        success: boolean;
        severity: 'abort' | 'error' | 'warning' | 'info' | 'success';
        /** Compiler selection or layer configuration is required. */
        detection: boolean;
        logMessages: {
            success: boolean;
            errors?: string[];
            warnings?: string[];
            info?: string[];
        };
        toolsOutputMessages?: string[];
    }

    export interface ClangdContext {
        /** Absolute path to the project file (*.cproject.yml). */
        projectFile: string;
        /** Context name (project[.build]+target). */
        context: string;
        /** Absolute folder of its compile_commands.json. */
        compileCommandsDir: string;
    }

    export interface Toolchain {
        /** Compiler name from the registration variable. */
        name: string;
        /** Semantic version from the registration variable. */
        version: string;
        /** Registered path, without path separator normalization or existence checks. */
        path: string;
        /** Exact environment variable name, such as AC6_TOOLCHAIN_6_24_0. */
        registrationVariable: string;
    }

    export interface PackFilter {
        /** Case-insensitive literal substring of id or description; missing scope matches the original requirement only. Omitted/empty means no restriction; whitespace is literal. */
        text?: string;
    }

    export interface MissingPackQuery {
        scope: 'missing';
        /** Exact context name in the currently loaded solution's active target set. */
        context: string;
        filter?: PackFilter;
    }

    export type PackQuery = MissingPackQuery | {
        scope?: 'all' | 'installed';
        filter?: PackFilter;
    } | {
        scope: 'used';
        /** Exact context name in the currently loaded solution's active target set. */
        context: string;
        filter?: PackFilter;
    };

    export interface PackData {
        /** Canonical vendor::name@version identifier; absent for missing requirements. */
        id?: string;
        version?: string;
        /** Undefined when installation status is unknown. Used scope sets true only with a matching non-missing resolved RPC reference. */
        installed?: boolean;
        /** Present only when supplied by RPC for this installed pack. */
        path?: string;
        description?: string;
        /** Original requirement and its origin for missing references. */
        pack?: string;
        origin?: string;
        resolvedPack?: string;
    }

    export interface PackQueryResult {
        packs: PackData[];
    }

    export type PackInstallResult = {
        pack: string;
        status: 'installed' | 'failed' | 'cancelled';
        path?: string;
        error?: string;
    };
}
