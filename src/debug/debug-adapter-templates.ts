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

import { Eta } from 'eta';
import { cloneDeep, isEqual } from 'lodash';
import type { Device } from '../json-rpc/csolution-rpc-client';
import type { DebugAdapterOptionValue, RegistryValue, UISection, UISectionChildren } from './debug-adapters-yaml-file';
import { isHexNumber, parseOptionNumber, resolveNumericField, storedOptionDefault } from './debug-adapter-options';
import { resolveSectionYamlBinding, sectionStoragePath, sectionYamlPath, sectionYamlNodeName, type SectionSelector } from './section-yaml-binding';
import { matchesSectionSelector, type DebuggerWrap } from '../solutions/files/csolution-wrap';

/** Device trace capabilities anticipated from GetDeviceInfo. */
export type DeviceTrace = {
    serialwire?: boolean;
    tracebuffer?: { name?: string; start?: number; size?: number }[];
};

/** Retains the complete RPC device object while accepting future trace metadata. */
export type DeviceWithTrace = Device & { trace?: DeviceTrace };

/** Full device information with explicit fallback trace capabilities. */
export type TemplateDevice = Omit<Partial<DeviceWithTrace>, 'trace'> & {
    trace: { serialwire: boolean; tracebuffer: NonNullable<DeviceTrace['tracebuffer']> };
};

/** Supplies legacy trace capabilities only when trace metadata is absent. */
export function templateDevice(device?: DeviceWithTrace): TemplateDevice {
    const trace = device?.trace;
    return cloneDeep({
        ...device,
        trace: trace === undefined
            ? { serialwire: true, tracebuffer: [{}] }
            : { ...trace, serialwire: trace.serialwire ?? false, tracebuffer: trace.tracebuffer ?? [] },
    });
}

/** Complete, detached sources available to registry expressions. */
export type AdapterTemplateContext = {
    config: Record<string, unknown>;
    device: TemplateDevice;
    processors?: Partial<NonNullable<Device['processors']>[number]>[];
};

/** Adds the selected adapter's registry defaults to the config exposed to UI expressions and preview inspection. */
export function configWithDefaults(config: Record<string, unknown>, defaults: Record<string, unknown> = {}): Record<string, unknown> {
    return { ...config, defaults };
}

/** Supplies selected processor records, including one unnamed record when processor names are unavailable. */
export function templateProcessors(device?: DeviceWithTrace, names?: readonly string[]): NonNullable<AdapterTemplateContext['processors']> {
    const records = device?.processors ?? [];
    if (names?.length) {
        return cloneDeep(names.map(name => records.find(record => record.name === name) ?? { name }));
    }
    if (names === undefined && records.length) {
        return cloneDeep(records);
    }
    const unnamed = records.filter(record => !record.name);
    return cloneDeep(unnamed.length ? unnamed : [{}]);
}

/** Associates projected leaves with their originating array records. */
type Projection = { value: unknown; scope: Map<object, unknown>; available: boolean };

/** Holds the host-only evaluator bound to the option's projected template context. */
const optionRules = Symbol('optionRules');

/** Runtime inputs for a single option in its concrete YAML map. */
type OptionRow = { entry: Record<string, unknown>; siblings: unknown[]; value: unknown; config?: Record<string, unknown> };

/** Visibility and diagnostic sent to the field presenter. */
type OptionState = { visible: boolean; warning?: string };

/** Evaluates registry rules against stored fields, independently for each sequence entry. */
export function resolveOptionState(option: UISectionChildren, row: OptionRow, validate = true): OptionState {
    const compiled = option as UISectionChildren & { [optionRules]?: (row: OptionRow, validate: boolean) => OptionState };
    return compiled[optionRules]?.(row, validate) ?? { visible: option.condition !== false };
}

/** Computes the missing defaults to write for each row, evaluating conditions against the same sibling snapshot. */
export function visibleOptionDefaults(
    rows: { stored: Record<string, unknown>; options: UISectionChildren[]; initialize?: boolean }[],
    config?: Record<string, unknown>,
): Record<string, DebugAdapterOptionValue>[] {
    const conditional: { index: number; option: UISectionChildren; value: DebugAdapterOptionValue }[] = [];
    const unconditional = rows.map(({ stored, options, initialize = true }, index) => {
        const defaults: Record<string, DebugAdapterOptionValue> = {};
        if (initialize) {
            for (const option of options) {
                const key = option['yml-node'];
                const value = storedOptionDefault(option);
                if (Object.prototype.hasOwnProperty.call(stored, key) || value === undefined) {
                    continue;
                }
                if (typeof option.condition === 'string') {
                    conditional.push({ index, option, value });
                } else if (option.condition !== false) {
                    defaults[key] ??= value;
                }
            }
        }
        return defaults;
    });

    // A condition may depend on a later default or a sibling. Only commit a stable set of visible values.
    let proposed = unconditional;
    for (let pass = 0; conditional.length && pass <= conditional.length; pass++) {
        const siblings = rows.map(({ stored, options }, index) => {
            const row = { ...stored, ...proposed[index] };
            options.forEach(option => resolveNumericField(row, option));
            return row;
        });
        const next = unconditional.map(values => ({ ...values }));
        for (const { index, option, value } of conditional) {
            const key = option['yml-node'];
            const entry = siblings[index];
            const row = { entry, siblings, value: entry[key], ...(config && { config }) };
            if (resolveOptionState(option, row, false).visible) {
                next[index][key] ??= value;
            }
        }
        if (isEqual(next, proposed)) {
            return next;
        }
        proposed = next;
    }
    return unconditional;
}

/** Runs registry expressions without converting their results to strings or reparsing JSON. */
const expressions = new Eta({ useWith: true, autoEscape: false });

/** Logs an expression failure and notifies storage callers before returning an empty result. */
function expressionFailure(expression: string, error: unknown, onError?: () => void): undefined {
    console.error(`Invalid adapter expression ${expression}:`, error);
    onError?.();
    return undefined;
}

/** Evaluates a read-only expression, logging failures and returning undefined so expansion can continue. */
function evaluate(expression: string, context: AdapterTemplateContext, scope: Map<object, unknown>, onError?: () => void): unknown {
    let result: unknown;
    const data = {
        ...context,
        capture: (value: unknown) => {
            result = value;
        },
    };
    try {
        expressions.renderString(`<% it.capture((${expression})); %>`, view(data, scope) as object);
        return result;
    } catch (error) {
        return expressionFailure(expression, error, onError);
    }
}

/** Preserves full arrays while resolving projected properties against their associated record. */
function view(value: unknown, scope: Map<object, unknown>, proxies = new WeakMap<object, object>()): unknown {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    const existing = proxies.get(value);
    if (existing) {
        return existing;
    }
    const proxy = new Proxy(value, {
        get(target, property) {
            if (Array.isArray(target) && !Reflect.has(target, property) && scope.has(target)) {
                const record = scope.get(target);
                return view(record && typeof record === 'object' ? Reflect.get(record, property) : undefined, scope, proxies);
            }
            return view(Reflect.get(target, property), scope, proxies);
        },
        set() {
            throw new Error('Template context is read-only');
        },
        deleteProperty() {
            throw new Error('Template context is read-only');
        },
        defineProperty() {
            throw new Error('Template context is read-only');
        },
    });
    proxies.set(value, proxy);
    return proxy;
}

/** Resolves typed values or interpolated text, logging template failures and returning undefined. */
function render(value: unknown, context: AdapterTemplateContext, scope: Map<object, unknown>, onError?: () => void): unknown {
    if (typeof value !== 'string' || !value.includes('${{')) {
        return value;
    }
    const whole = /^\$\{\{((?:(?!\$\{\{)[\s\S])*)\}\}$/.exec(value);
    if (whole) {
        return evaluate(whole[1], context, scope, onError);
    }
    try {
        const rendered = value.replace(/\$\{\{([\s\S]*?)\}\}/g, (_match, expression: string) => {
            const result = evaluate(expression, context, scope, onError);
            if (result !== null && typeof result === 'object') {
                throw new Error('Interpolated fields require scalar values');
            }
            return String(result ?? '');
        });
        if (rendered.includes('${{')) {
            throw new Error('Unclosed template expression');
        }
        return rendered;
    } catch (error) {
        return expressionFailure(value, error, onError);
    }
}

/** Evaluates declaration leaves once, retaining complete expression results as data. */
function renderFields(value: unknown, context: AdapterTemplateContext, scope: Map<object, unknown>, onError?: () => void): unknown {
    if (Array.isArray(value)) {
        return value.map(item => renderFields(item, context, scope, onError));
    }
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, field]) => [
            key, renderFields(field, context, scope, onError),
        ]));
    }
    return render(value, context, scope, onError);
}

/** Checks the concrete option before it can be used for rendering or storage. */
function normalizeOption(option: UISectionChildren): UISectionChildren {
    if (typeof option.name !== 'string' || typeof option['yml-node'] !== 'string' || !option['yml-node']) {
        throw new Error('Option name and YAML key must resolve to strings');
    }
    for (const text of [option.description, option.pname]) {
        if (text !== undefined && typeof text !== 'string') {
            throw new Error('Option description and processor must resolve to strings');
        }
    }
    if (option.type === 'number' || option.type === 'enum') {
        const range = option.range;
        if (range !== undefined) {
            const numericPair = Array.isArray(range) && range.length === 2 && range.every(Number.isFinite);
            if (!numericPair || range[0] > range[1]) {
                throw new Error('Option range must resolve to two ordered finite numbers');
            }
        }
    }
    if (option.type === 'number') {
        if (option.format !== undefined && option.format !== 'hex' && option.format !== 'decimal') {
            throw new Error('Invalid numeric option format');
        }
        if (option.scale !== undefined && (!Number.isFinite(option.scale) || option.scale <= 0)) {
            throw new Error('Invalid numeric option scale');
        }
        if (option.default !== undefined) {
            const invalidLiteral = typeof option.default === 'string' && !isHexNumber(option.default);
            if (invalidLiteral || parseOptionNumber(option.default) === undefined || storedOptionDefault(option) === undefined) {
                throw new Error('Invalid numeric option default');
            }
        }
    } else if (option.type === 'enum') {
        if (!Array.isArray(option.values)) {
            throw new Error('Enum values must resolve to a list');
        }
        const values = option.values.map(choice => {
            if (typeof choice === 'string' || typeof choice === 'number' || typeof choice === 'boolean') {
                return { name: String(choice), value: choice };
            }
            const name = choice.name ?? choice.value;
            const value = choice.value ?? choice.name;
            if (name === undefined || value === undefined) {
                throw new Error('Enum choices require a name or value');
            }
            return { ...choice, name: String(name), value };
        });
        return { ...option, values };
    } else if (option.type !== 'string' && option.type !== 'file') {
        throw new Error('Invalid option type');
    }
    return option;
}

/** Projects a property path through arrays, retaining unnamed records and source ordering. */
function project(value: unknown, path: string[], scope: Map<object, unknown>): Projection[] {
    if (Array.isArray(value)) {
        const selected = scope.has(value) ? [scope.get(value)] : value;
        return selected.flatMap(record => project(record, path, new Map(scope).set(value, record)));
    }
    if (path.length === 0) {
        return [{ value: value ?? null, scope, available: true }];
    }
    const next = value !== null && typeof value === 'object' ? Reflect.get(value, path[0]) : undefined;
    return project(next, path.slice(1), scope);
}

/** Rejects complex values before they can become YAML selectors or section identities. */
function selector(value: unknown, optional = false): SectionSelector {
    if (optional && (value === undefined || value === null || value === '')) {
        return null;
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean'
        || (typeof value === 'number' && Number.isFinite(value))) {
        return value;
    }
    throw new Error('Section value must expand to finite scalar selectors');
}

/** Matches a stored marker against the concrete values declared for a section. */
function matchesBindingSelector(binding: UISection['yml-node'], marker: unknown): boolean {
    if (typeof binding !== 'object' || binding.value === undefined) {
        return true;
    }
    const values = Array.isArray(binding.value) ? binding.value : [binding.value];
    return values.some(value => matchesSectionSelector(marker, value, binding.optional));
}

/** Reads existing object containers without materializing optional sections or candidate entries. */
function containers(parents: unknown[], section: UISection, depth: number): unknown[] {
    const binding = section['yml-node'];
    const name = sectionYamlNodeName(section) ?? (depth > 0 ? section.id : undefined);
    if (typeof binding === 'object' && typeof binding.value === 'string' && binding.value.includes('${{')) {
        // The bindings pass resolves the selector before its defaults can be assigned to entries.
        return [];
    }
    if (!name) {
        return parents;
    }
    return parents.flatMap(parent => {
        if (Array.isArray(parent)) {
            return parent.filter(entry => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                    return false;
                }
                const optional = typeof binding === 'object' && binding.optional === true;
                if (!Object.prototype.hasOwnProperty.call(entry, name) && !optional) {
                    return false;
                }
                return matchesBindingSelector(binding, entry[name]);
            });
        }
        if (parent && typeof parent === 'object') {
            if (typeof binding === 'object' && binding.optional && 'value' in binding) {
                const marker = Reflect.get(parent, name);
                if (marker === undefined || matchesBindingSelector(binding, marker)) {
                    return [parent];
                }
                return [];
            }
            const child = Reflect.get(parent, name);
            return child !== null && typeof child === 'object' ? [child] : [];
        }
        return [];
    });
}

/** Finds the stored rows sharing the option declaration's nearest YAML container. */
function storedOptionSiblings(branch: UISection[], stored: Record<string, unknown>): unknown[] {
    let nodes: unknown[] = [stored];
    let siblings = nodes;
    for (const [depth, section] of branch.entries()) {
        if (!sectionYamlNodeName(section) && !(depth > 0 && section.id)) {
            continue;
        }
        const parents = nodes;
        nodes = containers(parents, section, depth);
        siblings = parents.some(Array.isArray) ? parents.flat() : nodes.flat();
    }
    return siblings.filter(row => row !== null && typeof row === 'object' && !Array.isArray(row));
}

/** Builds the active configuration from stored values and visible defaults without changing the debugger YAML. */
export function effectiveDebugConfiguration(sections: UISection[], actual: unknown): Record<string, unknown> {
    const config = cloneDeep(actual && typeof actual === 'object' ? actual : {}) as Record<string, unknown>;
    const bindings = new Map<Record<string, unknown>, Map<string, UISectionChildren[]>>();

    const sequenceRows = new Map<Record<string, unknown>, Record<string, unknown>[]>();

    /** Records every visible binding for a field so that a hidden alias cannot mask a visible one. */
    function collectOptions(options: UISectionChildren[], node: unknown): void {
        const sequence = Array.isArray(node);
        const rows = (sequence ? node : [node]).filter((row): row is Record<string, unknown> =>
            row !== null && typeof row === 'object' && !Array.isArray(row));
        if (sequence) {
            for (const row of rows) {
                sequenceRows.set(row, rows);
            }
        }
        if (!options.length || !rows.length) {
            return;
        }
        const neighbors = sequenceRows.get(rows[0]) ?? rows;
        const siblings = neighbors.map(row => {
            const entry = { ...row };
            options.forEach(option => resolveNumericField(entry, option));
            return entry;
        });
        for (const [index, row] of rows.entries()) {
            const entry = siblings[sequence ? index : neighbors.indexOf(row)];
            const fields = bindings.get(row) ?? new Map<string, UISectionChildren[]>();
            bindings.set(row, fields);
            for (const option of options) {
                if (sequence && option.pname && option.pname !== row.pname) {
                    continue;
                }
                const key = option['yml-node'];
                const active = fields.get(key) ?? [];
                fields.set(key, active);
                if (option.condition === undefined || resolveOptionState(option, { entry, siblings, value: entry[key] }, false).visible) {
                    active.push(option);
                }
            }
        }
    }

    /** Checks conditions against stored rows before applying any changes to shared YAML containers. */
    function collect(definitions: UISection[], parents: unknown[], depth: number): void {
        for (const section of definitions) {
            if (section.readOnly) {
                continue;
            }
            const nodes = containers(parents, section, depth);
            for (const node of nodes) {
                collectOptions(section.options, node);
            }
            collect(section.subsections ?? [], nodes, depth + 1);
        }
    }
    collect(sections, [config], 0);

    for (const [row, fields] of bindings) {
        for (const [key, active] of fields) {
            if (!active.length) {
                delete row[key];
            }
            for (const option of active) {
                const fallback = storedOptionDefault(option);
                if (row[key] === undefined && fallback !== undefined) {
                    row[key] = fallback;
                }
                resolveNumericField(row, option);
            }
        }
    }
    return config;
}

/** Resolves storage defaults before rendering section text and conditions against a detached context. */
export function expandAdapterSections(
    sections: RegistryValue<UISection[]>, context: AdapterTemplateContext, debuggerWrap?: DebuggerWrap,
    overrides?: Record<string, DebugAdapterOptionValue>, processorNames?: readonly string[], registryDefaults?: Record<string, unknown>,
): UISection[] {
    const effectiveContext = { ...context, config: configWithDefaults(context.config, registryDefaults) };
    // Each pass makes defaults available to other declarations regardless of their source order.
    // Rebuild from explicit values so a provisional default can change as dependencies resolve.
    let initialOptions = 0;
    for (let pass = 0; ; pass++) {
        const bindings = expandSections(sections, effectiveContext, context.config, debuggerWrap, true, overrides, processorNames);
        const config = configWithDefaults(effectiveDebugConfiguration(bindings, context.config), registryDefaults);
        if (isEqual(effectiveContext.config, config)) {
            break;
        }
        const dependencyLimit = countDefaults(bindings) + 2;
        if (pass === 0) {
            initialOptions = dependencyLimit;
        }
        // An expression can also keep generating new option definitions on every pass.
        if (pass > dependencyLimit || pass > Math.max(256, initialOptions)) {
            const changing = Object.keys(config).filter(key => !isEqual(config[key], effectiveContext.config[key]));
            throw new Error('Adapter configuration defaults do not converge: ' + changing.join(', '));
        }
        effectiveContext.config = config;
    }
    return expandSections(sections, effectiveContext, context.config, debuggerWrap, false, overrides, processorNames);
}

/** Counts concrete dependencies to bound evaluation of mutually dependent defaults. */
function countDefaults(sections: UISection[]): number {
    return sections.reduce((count, section) => count + section.options.length + countDefaults(section.subsections ?? []), 0);
}

/** Identifies a declared options-only sequence whose entries share one set of fields. */
function hasRepeatableOptions(section: UISection, binding: UISection['yml-node']): boolean {
    if (typeof binding !== 'object' || binding.kind !== 'sequence') {
        return false;
    }
    if ('value' in binding || binding.select) {
        return false;
    }
    const hasChildLayout = section.subsections?.length || section['pname-options'] !== undefined;
    return !hasChildLayout && (section.options?.length ?? 0) > 0;
}

/** Expands storage bindings alone or complete UI sections, retaining configured selectors absent from capabilities. */
function expandSections(
    sections: RegistryValue<UISection[]>, context: AdapterTemplateContext, storedConfig: Record<string, unknown>,
    debuggerWrap: DebuggerWrap | undefined, bindingsOnly: boolean,
    overrides?: Record<string, DebugAdapterOptionValue>, processorNames?: readonly string[],
): UISection[] {
    /** Expands one sibling group and suppresses conflicting templated identities and selectors. */
    function expand(input: unknown, parents: UISection[], scope: Map<object, unknown>, inherited = true, literal = false): UISection[] {
        const definitions = literal ? input : render(input, context, scope);
        if (!Array.isArray(definitions)) {
            throw new Error('UI sections must resolve to a list');
        }
        const results = definitions.flatMap((entry, index) => {
            const generated = literal || typeof input === 'string' || typeof entry === 'string';
            const definition = literal || typeof input === 'string' ? entry : render(entry, context, scope);
            try {
                const expanded = expandOne(definition as UISection, parents, scope, inherited, generated);
                for (const section of expanded) {
                    if (!bindingsOnly && !section.id && !section.section && !sectionYamlNodeName(section)) {
                        section.layoutId = `section[${index}]`;
                    }
                }
                return expanded;
            } catch (error) {
                if (!bindingsOnly) {
                    console.error(`Invalid adapter section ${entry?.section ?? ''}:`, error);
                }
                return [];
            }
        });
        if (bindingsOnly) {
            return results;
        }
        const identities = new Map<string, number>();
        const addresses = new Map<string, number>();
        const namedIdentities = new Set(results.filter(section => !section.layoutId).map(section =>
            section.id ?? sectionYamlNodeName(section) ?? (parents.length ? section.section : section.section?.toLocaleLowerCase())));
        for (const result of results) {
            if (result.layoutId) {
                while (namedIdentities.has(result.layoutId)) {
                    result.layoutId += '#';
                }
            }
            const binding = result['yml-node'];
            const identity = result.id ?? sectionYamlNodeName(result) ?? result.section ?? '';
            identities.set(identity, (identities.get(identity) ?? 0) + 1);
            if (typeof binding === 'object' && 'value' in binding) {
                const address = JSON.stringify([binding.name, binding.value]);
                addresses.set(address, (addresses.get(address) ?? 0) + 1);
            }
        }
        return results.filter(result => {
            const binding = result['yml-node'];
            if (typeof binding !== 'object' || !('value' in binding)) {
                return true;
            }
            const duplicate = identities.get(result.id ?? binding.name)! > 1 || addresses.get(JSON.stringify([binding.name, binding.value]))! > 1;
            if (duplicate) {
                console.error(`Duplicate adapter section identity or selector: ${result.section}`);
            }
            return !duplicate;
        });
    }

    /** Resolves storage defaults or complete options in the current projected record. */
    function expandOptions(
        source: unknown, scope: Map<object, unknown>, literal: boolean, branch: UISection[],
    ): UISectionChildren[] {
        const section = branch[branch.length - 1];
        const prefix = sectionYamlPath(branch);
        if (Array.isArray(source) && source.length === 0) {
            return [];
        }
        const optionContext = { ...context, siblings: section.readOnly ? [] : storedOptionSiblings(branch, storedConfig) };
        const optionList = literal ? source : render(source, optionContext, scope);
        if (!Array.isArray(optionList)) {
            throw new Error('Section options must resolve to a list');
        }

        const options = optionList.flatMap(entry => {
            try {
                const generated = literal || typeof source === 'string';
                let option: UISectionChildren = entry;
                if (!generated) {
                    if (bindingsOnly && typeof entry === 'object' && entry !== null) {
                        const { type, pname, default: fallback, scale, format } = entry;
                        const storageFields = { type, pname, default: fallback, scale, format, 'yml-node': entry['yml-node'] };
                        option = renderFields(storageFields, optionContext, scope) as UISectionChildren;
                        option.condition = entry.condition;
                    } else {
                        const { condition, validation, 'validation-message': message, ...fields } = entry;
                        option = renderFields(fields, optionContext, scope, () => {
                            throw new Error('Option expression failed');
                        }) as UISectionChildren;
                        Object.assign(option, { condition, validation, 'validation-message': message });
                    }
                }
                option = { ...option };
                const key = [...prefix, option['yml-node']].join('.');
                if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
                    const override = overrides[key];
                    if (typeof override !== 'boolean' || option.type === 'enum') {
                        option.default = override;
                    }
                }
                if (bindingsOnly) {
                    if (typeof option['yml-node'] !== 'string' || !option['yml-node']) {
                        return [];
                    }
                    if (option.type === 'number' && !Number.isFinite(Number(storedOptionDefault(option)))) {
                        delete option.default;
                    }
                }
                const normalized = bindingsOnly ? option : normalizeOption(option);
                if (option.condition !== undefined || option.validation !== undefined) {
                    /** Uses the projected device context and the row's stored values on each refresh. */
                    const evaluateRules = (row: OptionRow, validate: boolean): OptionState => {
                        const rowContext = { ...context, ...row };
                        /** Generated declarations already contain final values. */
                        const resolve = (field: unknown) => generated ? field : render(field, rowContext, scope);
                        if (resolve(option.condition ?? true) !== true) {
                            return { visible: false };
                        }
                        if (!validate || resolve(option.validation ?? true) === true) {
                            return { visible: true };
                        }
                        const message = resolve(option['validation-message']);
                        return { visible: true, warning: typeof message === 'string' && message ? message : 'Invalid value.' };
                    };
                    Object.assign(normalized, { [optionRules]: evaluateRules });
                }
                return [normalized];
            } catch (error) {
                if (!bindingsOnly) {
                    console.error(`Invalid option in adapter section ${section.section}:`, error);
                }
                return [];
            }
        });
        if (section['pname-options'] !== undefined && processorNames !== undefined) {
            const names = processorNames.length ? processorNames : [''];
            return names.flatMap(pname => options.map(option => ({ ...option, pname })));
        }
        return options;
    }

    /** Resolves an optional selector sequence, then renders fields in each corresponding record scope. */
    function expandOne(definition: UISection, parents: UISection[], scope: Map<object, unknown>, inherited: boolean, literal: boolean): UISection[] {
        const {
            'yml-node': source, options = [], subsections, id: declaredId, condition,
            'condition-message': conditionMessage, 'pname-options': perProcessor, ...presentation
        } = definition;
        let selectorFailed = false;
        const raw = literal ? source : render(source, context, scope, () => {
            selectorFailed = true;
        }) as UISection['yml-node'];
        const literalBinding = literal || typeof source === 'string';
        /** Resolves a binding member only when it came from the registry declaration itself. */
        const bindingField = (value: unknown, itemScope: Map<object, unknown>, onError?: () => void): unknown => {
            return literalBinding ? value : renderFields(value, context, itemScope, onError);
        };
        const hasValue = typeof raw === 'object' && 'value' in raw;
        const inheritedReadOnly = definition.readOnly === true || parents.some(parent => parent.readOnly);
        const path = !literalBinding && hasValue && typeof raw.value === 'string'
            ? /^\$\{\{\s*((?:config|device|processors)(?:\.[A-Za-z_$][\w$]*)+)\s*\}\}$/.exec(raw.value)?.[1].split('.') : undefined;
        let projections: Projection[] = [{ value: null, scope, available: true }];
        if (hasValue) {
            if (path) {
                projections = project(context, path, scope);
            } else {
                const result = bindingField(raw.value, scope, () => {
                    selectorFailed = true;
                });
                projections = (Array.isArray(result) ? result : [result]).map(value => ({ value: value ?? null, scope, available: true }));
            }
            const marker = bindingField(raw.name, scope);
            const optional = bindingField(raw.optional, scope) === true;
            const stored = inheritedReadOnly ? undefined : debuggerWrap?.getSection(sectionStoragePath(parents))?.item;
            if (typeof marker === 'string' && stored?.isSequence()) {
                for (const entry of stored.getChildren()) {
                    if (!entry.isMap()) {
                        continue;
                    }
                    const node = entry.getChild(marker);
                    if (!node && !optional) {
                        continue;
                    }
                    const storedValue = node?.getText() === '' ? '' : node?.toObject();
                    const value = selector(storedValue ?? null, optional);
                    if (projections.some(projection => selector(projection.value, optional) === value)) {
                        continue;
                    }
                    // Only projected templates own entries not explicitly enumerated by a scalar binding.
                    if (path) {
                        const orphanScope = new Map(scope);
                        let source: unknown = context;
                        for (let index = 0; index < path.length; index++) {
                            if (Array.isArray(source)) {
                                let record: unknown = value === null ? undefined : value;
                                for (const key of path.slice(index).reverse()) {
                                    record = { [key]: record };
                                }
                                orphanScope.set(source, record);
                                break;
                            }
                            source = source && typeof source === 'object' ? Reflect.get(source, path[index]) : undefined;
                        }
                        projections.push({ value, scope: orphanScope, available: false });
                    }
                }
            }
        }
        const seenSelectors = new Set<SectionSelector>();
        return projections.flatMap<UISection>(projection => {
            const itemScope = projection.scope;
            let readOnly = inheritedReadOnly || selectorFailed;
            /** Prevents editing when a failed expression leaves the storage location unknown. */
            const onStorageError = (): void => {
                readOnly = true;
            };
            let resolvedBinding = raw;
            if (typeof raw === 'object' && raw !== null) {
                const fields = { ...raw };
                delete fields.value;
                const binding = bindingField(fields, itemScope, onStorageError) as typeof raw;
                resolvedBinding = { ...binding };
                if (hasValue) {
                    const value = selector(projection.value, binding.optional);
                    if (seenSelectors.has(value)) {
                        return [];
                    }
                    seenSelectors.add(value);
                    resolvedBinding.value = value;
                }
            }
            const name = typeof resolvedBinding === 'object' ? resolvedBinding.name : resolvedBinding;
            if (source !== undefined && (name === undefined || name === null || name === '')) {
                readOnly = true;
            }
            if (readOnly) {
                resolvedBinding = undefined;
            }
            if (resolvedBinding !== undefined) {
                resolveSectionYamlBinding(resolvedBinding);
            }
            const usesIdForStorage = raw === undefined && parents.length > 0;
            const resolveId = !bindingsOnly || usesIdForStorage;
            /** Resolves fields in the scope of the current projected processor or selector. */
            const field = (value: unknown, onError?: () => void): unknown => {
                return literal ? value : renderFields(value, context, itemScope, onError);
            };
            const id = resolveId ? field(declaredId, usesIdForStorage ? onStorageError : undefined) as string | undefined : declaredId;
            if (usesIdForStorage && declaredId !== undefined && !id) {
                readOnly = true;
            }
            const storage: UISection = {
                ...definition, id, 'yml-node': resolvedBinding,
                ...(readOnly ? { readOnly: true, usage: undefined } : {}),
            };
            // Older registries use a bare YAML key to enable per-processor fields.
            storage['pname-options'] = perProcessor === null ? true : field(perProcessor) as boolean | undefined;
            storage.options = expandOptions(options, itemScope, literal, [...parents, storage]);
            if (bindingsOnly) {
                if (subsections !== undefined) {
                    storage.subsections = expand(subsections, [...parents, storage], itemScope, inherited, literal);
                }
                return storage;
            }
            const ui: UISection = {
                ...storage,
                ...field(presentation) as typeof presentation,
            };
            ui.section ??= '';
            if (readOnly) {
                ui.readOnly = true;
                ui.usage = undefined;
            }
            if (typeof ui.section !== 'string') {
                throw new Error('Section labels must resolve to strings or null');
            }
            // Legacy YAML registries spell the selection flag as on or off.
            const select: unknown = ui.select;
            if (select === 'on' || select === 'off') {
                ui.select = select === 'on';
            }
            for (const flag of [ui.collapsible, ui.select, ui['pname-options']]) {
                if (flag !== undefined && typeof flag !== 'boolean') {
                    throw new Error('Section flags must resolve to booleans');
                }
            }
            // Translate registry vocabulary into the existing add/remove presentation states.
            if (ui.usage === 'fixed') {
                delete ui.usage;
            } else if (ui.usage === 'addable') {
                ui.usage = 'available';
            } else if (ui.usage === 'added') {
                ui.usage = 'used';
            } else if (ui.usage !== undefined && !['available', 'used'].includes(ui.usage)) {
                throw new Error('Invalid section usage');
            }
            if (ui['subsections-layout'] !== undefined && !['navigation', 'content'].includes(ui['subsections-layout'])) {
                throw new Error('Invalid subsections layout');
            }
            for (const text of [ui.id, ui.description, ui.warning]) {
                if (text !== undefined && typeof text !== 'string') {
                    throw new Error('Section text fields must resolve to strings');
                }
            }
            if (hasValue && !ui.id) {
                ui.id = JSON.stringify([sectionYamlNodeName(ui) ?? sectionYamlNodeName(definition), selector(projection.value, typeof resolvedBinding === 'object' && resolvedBinding.optional)]);
            }
            const allowed = inherited && projection.available && field(condition ?? true) === true;
            if (condition !== undefined || !allowed) {
                ui.condition = allowed;
            }
            if (!allowed) {
                ui.warning = field(conditionMessage) as string | undefined
                    ?? 'This section is not supported by the current device or debugger configuration.';
            }
            if (readOnly) {
                ui.warning = 'The storage location could not be resolved. These settings are read-only.';
            }
            if (ui.warning !== undefined && typeof ui.warning !== 'string') {
                throw new Error('Section warnings must resolve to strings');
            }
            delete ui['condition-message'];
            if (subsections !== undefined) {
                ui.subsections = expand(subsections, [...parents, ui], itemScope, allowed, literal);
            }
            ui.repeatableOptions = hasRepeatableOptions(ui, resolvedBinding);
            return ui;
        });
    }
    return expand(sections, [], new Map());
}
