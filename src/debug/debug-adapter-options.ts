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

import type { DebugAdapterOptionValue, UISectionChildren } from './debug-adapters-yaml-file';

/** Numeric option metadata used for display values and edits. */
type NumberOption = Extract<UISectionChildren, { type: 'number' }>;

/** Recognizes complete unsigned hexadecimal literals, including zero-padded addresses. */
export function isHexNumber(input: unknown): boolean {
    return typeof input === 'string' && /^0x[0-9a-f]+$/i.test(input);
}

/** Accepts complete decimal and hexadecimal input and rejects unsafe hex integers. */
export function parseOptionNumber(input: string | number): number | undefined {
    const text = String(input).trim();
    const value = Number(text);
    if (isHexNumber(text)) {
        return Number.isSafeInteger(value) ? value : undefined;
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) && Number.isFinite(value)) {
        return value;
    }
    return undefined;
}

/** Converts a declared numeric field in a detached rule context to its storage-unit number. */
export function resolveNumericField(entry: unknown, option: UISectionChildren): void {
    if (option.type !== 'number' || !entry || typeof entry !== 'object') {
        return;
    }
    const key = option['yml-node'];
    const value = Reflect.get(entry, key);
    if (typeof value === 'string') {
        const numeric = parseOptionNumber(value);
        if (numeric !== undefined) {
            Reflect.set(entry, key, numeric);
        }
    }
}

/** Retains hex digits when units are unchanged and uses YAML's lowercase radix prefix. */
function formatHex(value: number, source?: string | number): string | undefined {
    if (!Number.isSafeInteger(value) || value < 0) {
        return undefined;
    }
    if (typeof source === 'string' && isHexNumber(source) && Number(source) === value) {
        return '0x' + source.slice(2);
    }
    return '0x' + value.toString(16);
}

/** Displays the stored radix, falling back to the declaration only for missing values. */
export function readNumberOption(option: NumberOption, raw: string | undefined): number | string {
    if (raw === undefined) {
        if (option.default === undefined) {
            return '';
        }
        const value = Number(option.default);
        if (option.format === 'hex' || (option.format === undefined && isHexNumber(option.default))) {
            return formatHex(value, option.default) ?? value;
        }
        return value;
    }
    const numeric = parseOptionNumber(raw);
    if (numeric === undefined) {
        return raw;
    }
    const display = numeric / (option.scale ?? 1);
    if (isHexNumber(raw)) {
        return formatHex(display, raw) ?? display;
    }
    return display;
}

/** Bounds and scales a valid draft while preserving its explicitly entered radix. */
export function normalizeNumberOption(option: NumberOption, input: string | number): string | number | undefined {
    const text = String(input).trim();
    if (!text) {
        return '';
    }
    const numeric = parseOptionNumber(text);
    if (numeric === undefined || !Number.isInteger(numeric)) {
        return undefined;
    }
    const minimum = Math.ceil(option.range?.[0] ?? -Infinity);
    const maximum = Math.floor(option.range?.[1] ?? Infinity);
    if (minimum > maximum) {
        return undefined;
    }
    const bounded = Math.min(Math.max(numeric, minimum), maximum);
    const stored = bounded * (option.scale ?? 1);
    if (isHexNumber(text)) {
        return formatHex(stored, text);
    }
    return Number.isFinite(stored) ? stored : undefined;
}

/** Checks numeric enum choices against their resolved inclusive bounds, retaining symbolic choices. */
export function enumValueInRange(option: Extract<UISectionChildren, { type: 'enum' }>, value: DebugAdapterOptionValue): boolean {
    if (typeof value === 'boolean') {
        return true;
    }
    const numeric = parseOptionNumber(value);
    return !option.range || numeric === undefined || (numeric >= option.range[0] && numeric <= option.range[1]);
}

/** Converts a declared default to storage units without losing its initial radix. */
export function storedOptionDefault(option: UISectionChildren): DebugAdapterOptionValue | undefined {
    if (option.type !== 'number' || option.default === undefined) {
        return option.default;
    }
    const stored = Number(option.default) * (option.scale ?? 1);
    if (option.format === 'hex' || (option.format === undefined && isHexNumber(option.default))) {
        return formatHex(stored, option.default);
    }
    return Number.isFinite(stored) ? stored : undefined;
}
