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
 * Terminal Driver
 *
 * This driver provides automation for VS Code's Terminal panel, allowing tests
 * to switch between terminals and verify their content.
 */

import { expect } from '@playwright/test';
import type * as playwright from '@playwright/test';
import { VsCodeDriver } from '../infrastructure/vscode-driver';
import { QUICK_PICK_DELAY_MS, QUICK_PICK_TIMEOUT_MS, PANEL_VISIBILITY_TIMEOUT_MS, PANEL_TEXT_TIMEOUT_MS } from '../constants';
import { log } from '../utils/logger';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

type RunCommandOptions = {
    allowFailure?: boolean;
    timeout?: number;
};

type TerminalCommandResult = {
    exitCode: number;
    output: string;
};

export class TerminalDriver {
    public constructor(private readonly vscode: VsCodeDriver) { }

    public async switchTerminal(terminalName: string): Promise<void> {
        log('debug', `[switchTerminal] Switching to terminal: "${terminalName}"`);
        await this.vscode.page.getCommands().runCommandFromPalette('Terminal: Switch Active Terminal');

        // Wait for the quick pick to appear
        log('debug', `[switchTerminal] Waiting ${QUICK_PICK_DELAY_MS}ms for quick pick to appear`);
        await new Promise(resolve => setTimeout(resolve, QUICK_PICK_DELAY_MS));

        // Select the terminal from the quick pick
        // Wait for the quick pick list to appear
        const quickPickList = this.vscode.page.getLocator('.quick-input-list');
        log('debug', `[switchTerminal] Waiting for quick pick list to become visible (timeout: ${QUICK_PICK_TIMEOUT_MS}ms)`);
        await quickPickList.waitFor({ state: 'visible', timeout: QUICK_PICK_TIMEOUT_MS });

        // Find the desired terminal
        const terminalItem = this.vscode.page.getLocator(`.quick-input-list .monaco-list-row:has-text("${terminalName}")`);
        const count = await terminalItem.count();
        log('debug', `[switchTerminal] Found ${count} terminal(s) matching "${terminalName}"`);

        await terminalItem.first().click();
        log('debug', `[switchTerminal] Clicked terminal "${terminalName}"`);
    }

    getTerminalPanel(): playwright.Locator {
        return this.vscode.page.getLocator('#workbench\\.panel\\.terminal');
    }

    async waitForTerminalEntry(text: string | RegExp): Promise<void> {
        const terminalPanel = this.getTerminalPanel();
        await terminalPanel.waitFor({ state: 'visible', timeout: PANEL_VISIBILITY_TIMEOUT_MS });
        await terminalPanel.getByText(text).first().waitFor({ state: 'visible', timeout: PANEL_TEXT_TIMEOUT_MS });
    }

    private getActiveTerminal(): playwright.Locator {
        return this.vscode.page
            .getPage()
            .locator('.xterm')
            .first();
    }

    public async ensureTerminal(): Promise<void> {
        await this.vscode.page
            .getCommands()
            .runCommandFromPalette('Terminal: Focus Terminal');

        await this.getActiveTerminal().waitFor({
            state: 'visible',
            timeout: 10_000,
        });
    }

    public async runCommand(
        command: string,
        options: RunCommandOptions = {},
    ): Promise<TerminalCommandResult> {
        const {
            allowFailure = false,
            timeout = 120_000,
        } = options;

        await this.ensureTerminal();

        const id = crypto.randomUUID();
        const marker = `__E2E_COMMAND_COMPLETE_${id}__`;

        const completionFile = path.join(
            os.tmpdir(),
            `cmsis-e2e-command-${id}.txt`,
        );

        const pendingFile = `${completionFile}.tmp`;

        // Capture only this command's output. Windows PowerShell can set $? to false
        // when a successful native command writes to stderr, so prefer its exit code.
        const wrappedCommand = process.platform === 'win32'
            ? [
                '$global:LASTEXITCODE=$null',
                `try { $commandOutput=${command} 2>&1; $succeeded=$?; ` +
                '$exitCode=if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($succeeded) { 0 } else { 1 } ' +
                '} catch { $commandOutput=$_; $exitCode=1 }',
                '$commandOutput',
                `Set-Content -LiteralPath "${pendingFile}" -Encoding UTF8 -Value @($commandOutput; "${marker}:$exitCode") -ErrorAction Stop`,
                `Move-Item -LiteralPath "${pendingFile}" -Destination "${completionFile}"`,
            ].join('; ')
            : [
                `commandOutput=$(${command} 2>&1)`,
                'exitCode=$?',
                'printf \'%s\\n\' "$commandOutput"',
                `printf '%s\\n${marker}:%s\\n' "$commandOutput" "$exitCode" > "${pendingFile}" && mv -- "${pendingFile}" "${completionFile}"`,
            ].join('; ');

        const terminal = this.getActiveTerminal();

        try {
            await terminal.pressSequentially(wrappedCommand);
            await terminal.press('Enter');

            // The shell publishes the completed output by renaming the temporary file.
            const markerPattern = new RegExp(`${marker}:(-?\\d+)\\s*$`);
            let result = '';
            await expect.poll(
                () => {
                    if (fs.existsSync(completionFile)) {
                        result = fs.readFileSync(completionFile, 'utf8');
                    }
                    return markerPattern.test(result);
                },
                {
                    timeout,
                    message: `Waiting for command to complete: ${command}`,
                },
            ).toBe(true);

            const match = result.match(markerPattern);

            if (!match) {
                throw new Error(
                    `Unable to determine exit code for command: ${command}`,
                );
            }

            const exitCode = Number(match[1]);
            const output = result.slice(0, match.index).trim();

            if (exitCode !== 0 && !allowFailure) {
                throw new Error(
                    `Command failed with exit code ${exitCode}: ${command}` +
                    (output ? `\n${output}` : ''),
                );
            }

            return { exitCode, output };
        } finally {
            fs.rmSync(completionFile, { force: true });
            fs.rmSync(pendingFile, { force: true });
        }
    }
}
