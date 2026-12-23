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

import { TerminalDriver } from '../../../drivers/Terminal-driver';
import { VsCodeDriver } from '../../../infrastructure/vscode-driver';
import * as fs from 'fs-extra';
import * as path from 'path';
import { CMSIS_TOOLBOX_FOLDER } from '../../../../manifest';
import type {
    CreateSolutionFixture,
    RequiredPack,
} from './wf-001-refapp-fvp-solution';

const PACK_INDEX_URL = 'https://www.keil.com/pack/index.pidx';

// Pack setup runs before a solution environment is active. Use the bundled executable
// without relying on the integrated terminal's PATH.
const isWindows = process.platform === 'win32';
const cpackgetPath = path.join(CMSIS_TOOLBOX_FOLDER, 'bin', isWindows ? 'cpackget.exe' : 'cpackget');
const cpackgetCommand = isWindows
    ? `& '${cpackgetPath.replaceAll("'", "''")}'`
    : `'${cpackgetPath.replaceAll("'", "'\"'\"'")}'`;

export const prepareCmsisEnvironment = async (
    vsCodeDriver: VsCodeDriver,
    fixture: CreateSolutionFixture,
): Promise<void> => {
    const terminalDriver = new TerminalDriver(vsCodeDriver);

    const setupDirectory = path.join(
        vsCodeDriver.testWorkspaceDirectory,
        '.e2e-setup',
    );

    // Check the same interpreter the integrated terminal will use for pip and FVP.
    if (fixture.required_python_packages.length > 0) {
        const python = await terminalDriver.runCommand('python --version', { allowFailure: true });
        if (python.exitCode !== 0 || !/^Python 3\.11\./.test(python.output)) {
            throw new Error(
                'UC-002 requires Python 3.11. Activate a Python 3.11 virtual environment before running npm run e2e. ' +
                'See src/e2e-tests/README.md.\n' +
                `python --version returned exit code ${python.exitCode}: ${python.output}`,
            );
        }

        await terminalDriver.runCommand(
            `python -m pip install ${fixture.required_python_packages.join(' ')}`,
        );
    }

    if (!await fs.pathExists(cpackgetPath)) {
        throw new Error(`Bundled cpackget not found at ${cpackgetPath}. Run npm ci before the E2E tests.`);
    }

    await preparePackRoot(terminalDriver);

    for (const pack of fixture.required_packs) {
        const source = await resolvePackSource(
            terminalDriver,
            pack,
            setupDirectory,
        );

        await installPack(
            terminalDriver,
            pack,
            source,
        );
    }

    await vsCodeDriver.page
        .getCommands()
        .runCommandFromPalette('View: Kill All Terminals');
};

const preparePackRoot = async (
    terminalDriver: TerminalDriver,
): Promise<void> => {
    const listResult = await terminalDriver.runCommand(
        `${cpackgetCommand} list --quiet`,
        {
            allowFailure: true,
        },
    );

    if (listResult.exitCode !== 0) {
        await terminalDriver.runCommand(
            `${cpackgetCommand} init ${PACK_INDEX_URL}`,
        );
    }

    await terminalDriver.runCommand(
        `${cpackgetCommand} update-index`,
    );
};

const installPack = async (
    terminalDriver: TerminalDriver,
    pack: RequiredPack,
    source: string,
): Promise<void> => {
    const agreeLicense = pack.agree_embedded_license
        ? ' --agree-embedded-license'
        : '';

    await terminalDriver.runCommand(
        `${cpackgetCommand} add "${source}"${agreeLicense}`,
    );
};

const resolvePackSource = async (
    terminalDriver: TerminalDriver,
    pack: RequiredPack,
    setupDirectory: string,
): Promise<string> => {
    if (!pack.repository) {
        return pack.source;
    }

    const checkoutDirectory = path.join(
        setupDirectory,
        pack.repository.directory,
    );

    const packSource = path.join(
        checkoutDirectory,
        pack.source,
    );

    if (!await fs.pathExists(packSource)) {
        if (await fs.pathExists(checkoutDirectory)) {
            throw new Error(
                `Repository checkout exists but pack source was not found: ${packSource}`,
            );
        }

        await fs.ensureDir(setupDirectory);

        await terminalDriver.runCommand(
            `git clone --depth 1 "${pack.repository.url}" "${checkoutDirectory}"`,
        );
    }

    return packSource;
};
