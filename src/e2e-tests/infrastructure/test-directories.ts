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

/**
 * Test Workspace and Directory Management
 *
 * This module manages the creation and cleanup of isolated test directories used
 * during E2E testing. Each test gets an isolated workspace to prevent test
 * interference and allow parallel execution.
 *
 * Key responsibilities:
 * - Create temporary test directories (workspace, extensions, user data, pack cache)
 * - Copy source workspaces to isolated test locations
 * - Clean up test directories after test completion
 * - Handle graceful cleanup of .vscode directories (ignore ENOENT errors)
 */

import { promises as fs } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { promisify } from 'util';
import { ncp } from 'ncp';
import { log } from '../utils/logger';

export type TestDirectories = {
    root: string;
    extensions: string;
    workspace: string;
    packCache: string;
    userData: string;
}

// User settings applied to the isolated test profile. Recent VS Code versions auto-open the
// Chat/Agent secondary side bar for new profiles. That panel grabs keyboard focus, which makes
// the command palette (Ctrl+Shift+P) flaky in CI: command text can leak into the chat input and
// get submitted as an agent prompt instead of running the command. Hiding the secondary side bar
// and disabling the chat command center keeps focus on the editor so palette-driven steps stay
// deterministic.
const TEST_USER_SETTINGS = {
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'chat.commandCenter.enabled': false,
    'workbench.startupEditor': 'none',
    // The terminal driver uses PowerShell syntax on Windows and POSIX shell syntax on Linux.
    'terminal.integrated.defaultProfile.windows': 'PowerShell',
    'terminal.integrated.defaultProfile.linux': 'bash',
};

export const createTestDirectories = async (): Promise<TestDirectories> => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'csolution-e2e-'));
    const extensions = path.join(root, 'extensions-dir');
    const userData = path.join(root, 'user-data');
    const workspace = path.join(root, 'e2e-workspace');
    const packCache = path.join(root, 'packs');
    await fs.mkdir(extensions);
    await fs.mkdir(userData);
    await fs.mkdir(packCache);
    await fs.mkdir(workspace);
    await writeUserSettings(userData);
    log('debug', `Created test directories in ${root}`);
    return { root, extensions, userData, workspace, packCache };
};

const writeUserSettings = async (userData: string): Promise<void> => {
    const userDir = path.join(userData, 'User');
    await fs.mkdir(userDir, { recursive: true });
    await fs.writeFile(
        path.join(userDir, 'settings.json'),
        JSON.stringify(TEST_USER_SETTINGS, null, 4)
    );
};

export type WorkspaceOptions = {
    sourceDir: string | undefined;
    testDirectories: TestDirectories;
    settings: unknown
}

export const createWorkspace = async ({ sourceDir, testDirectories }: Omit<WorkspaceOptions, 'settings'>): Promise<void> => {
    const workspaceEntries = await fs.readdir(testDirectories.workspace);
    await Promise.all(workspaceEntries.map(entry =>
        fs.rm(path.join(testDirectories.workspace, entry), { recursive: true, force: true })
    ));

    if (sourceDir) {
        await promisify(ncp)(sourceDir, testDirectories.workspace);
    }

    log('debug', `Test workspace set up in ${testDirectories.workspace}`);
};

export const tryCleanTestDirectories = async (testDirectories: TestDirectories): Promise<void> => {
    const doDelete = () => fs.rm(testDirectories.root, { recursive: true });

    try {
        await doDelete();
    } catch (error1) {
        log('warn', 'Failed to delete test directories. It is likely that a process was still writing to them. Retrying…', error1);
        try {
            await doDelete();
        } catch (error2) {
            log('warn', `Failed to delete test directories at ${testDirectories.root}. Will not try a second time.`, error2);
        }
    }
};
