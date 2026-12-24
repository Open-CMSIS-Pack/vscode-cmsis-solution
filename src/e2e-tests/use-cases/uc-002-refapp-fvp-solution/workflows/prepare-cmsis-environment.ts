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

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { getCmsisToolboxRoot } from '../../../../utils/path-utils';
import { TASK_TIMEOUT_MS } from '../../../constants';
import type { CreateSolutionFixture } from './wf-001-refapp-fvp-solution';

const PACK_INDEX_URL = 'https://www.keil.com/pack/index.pidx';
const execute = promisify(execFile);

const makeDirectoriesWritable = async (directory: string): Promise<void> => {
    await fs.chmod(directory, 0o700);
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            await makeDirectoriesWritable(path.join(directory, entry.name));
        }
    }
};

const removeWorkerDirectory = async (directory: string): Promise<void> => {
    const options = { recursive: true, force: true };
    try {
        await fs.rm(directory, options);
    } catch (error) {
        if (process.platform === 'win32' || (error as NodeJS.ErrnoException).code !== 'EACCES') {
            throw error;
        }

        // cpackget protects installed packs. Restore directory write access only
        // inside this worker's private temporary tree before removing it.
        await makeDirectoriesWritable(directory);
        await fs.rm(directory, options);
    }
};

export const prepareCmsisEnvironment = async (
    fixture: CreateSolutionFixture,
    runTests: (fixture: CreateSolutionFixture) => Promise<void>,
): Promise<void> => {
    const cpackget = path.join(getCmsisToolboxRoot(), 'bin', process.platform === 'win32' ? 'cpackget.exe' : 'cpackget');
    const previousPackRoot = process.env.CMSIS_PACK_ROOT;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'uc-002-'));

    try {
        // Keep the local pack registration and its temporary checkout together for the worker's lifetime.
        process.env.CMSIS_PACK_ROOT = path.join(directory, 'packs');
        await execute(cpackget, ['init', PACK_INDEX_URL], { timeout: TASK_TIMEOUT_MS });

        for (const pack of fixture.required_packs) {
            let source = pack.source;
            if (pack.repository) {
                const checkout = path.join(directory, pack.repository.directory);
                await execute('git', ['clone', '--depth', '1', pack.repository.url, checkout], { timeout: TASK_TIMEOUT_MS });
                source = path.join(checkout, pack.source);
            }

            const args = ['add', source];
            if (pack.agree_embedded_license) {
                args.push('--agree-embedded-license');
            }
            await execute(cpackget, args, { timeout: TASK_TIMEOUT_MS });
        }

        await runTests(fixture);
    } finally {
        if (previousPackRoot === undefined) {
            delete process.env.CMSIS_PACK_ROOT;
        } else {
            process.env.CMSIS_PACK_ROOT = previousPackRoot;
        }
        await removeWorkerDirectory(directory);
    }
};
