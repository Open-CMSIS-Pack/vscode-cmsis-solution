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

import { type DebugAdapterOptionValue, UISection, UISectionChildren } from '../../debug/debug-adapters-yaml-file';
import { resolveOptionState } from '../../debug/debug-adapter-templates';
import { enumValueInRange, normalizeNumberOption, readNumberOption, resolveNumericField } from '../../debug/debug-adapter-options';
import { sectionYamlNodeName, sectionStoragePath } from '../../debug/section-yaml-binding';
import type { CTreeItem, ITreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { canAppendOptionEntry, optionSequenceEntries, optionSiblingEntries, sectionIdentity } from '../../debug/debug-adapter-sections';
import { DebuggerWrap } from '../../solutions/files/csolution-wrap';
import {
    AdapterHeader, AdapterSnapshot, SettingsActionRequest, SettingsField, SettingsFieldBase, SettingsSection, settingsIdentity,
} from './settings-contract';

export type AdapterSettingsContext = {
    identity: string[];
    adapters: string[];
    adapter: string;
    processors: string[];
    startProcessor: string;
    autoUpdate: boolean;
    sections: UISection[];
    debugger?: DebuggerWrap;
};

/** Host-only addresses. These never form part of a snapshot or an action request. */
export type AdapterSettingsAction = {
    kind: 'edit' | 'browse' | 'open' | 'toggle' | 'add' | 'remove' | 'appendEntry' | 'removeEntry'
        | 'adapter' | 'processor' | 'autoUpdate' | 'enableDebugger';
    root: string;
    path: string[];
    option?: UISectionChildren;
    entry?: ITreeItem<CTreeItem>;
    value?: DebugAdapterOptionValue;
    canEnable?: boolean;
};

/** Assigns distinct dropdown keys when different YAML scalars have the same display text. */
function enumChoiceKeys(option: Extract<UISectionChildren, { type: 'enum' }>): Map<DebugAdapterOptionValue, string> {
    const values = new Set(option.values.map(choice => choice.value));
    const distinctLabels = new Set(Array.from(values, String));
    const needsTypedKeys = distinctLabels.size < values.size;
    const keys = new Map<DebugAdapterOptionValue, string>();
    for (const value of values) {
        keys.set(value, needsTypedKeys ? JSON.stringify([value]) : String(value));
    }
    return keys;
}

/** Registers a host-only address and returns the opaque action identity exposed to the webview. */
type RegisterAction = (address: AdapterSettingsAction, identity: string[]) => string;

/** Resolves field values and actions into a presentation-only, context-scoped snapshot. */
export class AdapterSettingsPresenter {
    private revision = 0;
    private sequence = 0;
    private readonly identities = new Map<string, string>();
    /** Tracks sequence entries by node identity while the debugger tree is edited in place. */
    private entryIdentities = new WeakMap<ITreeItem<CTreeItem>, string>();
    private actions = new Map<string, { address: AdapterSettingsAction; availableSince: number }>();
    private snapshot?: AdapterSnapshot;

    /** Prepares canonical display values and records which actions are available in this revision. */
    public prepare(context: AdapterSettingsContext): AdapterSnapshot {
        this.revision++;
        const contextId = this.identity('context', context.identity);
        const previousActions = this.actions;
        this.actions = new Map();

        /** Preserves action identities while detecting interruptions in their availability. */
        const action: RegisterAction = (address, identity) => {
            const id = this.identity('action', [contextId, address.kind, ...identity]);
            this.actions.set(id, {
                address,
                availableSince: previousActions.get(id)?.availableSince ?? this.revision,
            });
            return id;
        };

        this.snapshot = {
            contextId,
            revision: this.revision,
            header: this.prepareHeader(context, action),
            sections: context.sections.map(section => this.prepareSection(context, contextId, [section], false, action)),
        };
        return this.snapshot;
    }

    /** Discards entry identities when undo or redo can reuse tree nodes for different entries. */
    public invalidateEntryIdentities(): void {
        this.entryIdentities = new WeakMap();
    }

    /** Rejects stale/unknown actions, validates types and converts edited display values to storage units. */
    public resolve(request: SettingsActionRequest): AdapterSettingsAction | undefined {
        if (!this.snapshot || request.contextId !== this.snapshot.contextId
            || request.revision > this.snapshot.revision) {
            return undefined;
        }
        const availableAction = this.actions.get(request.actionId);
        if (!availableAction || request.revision < availableAction.availableSince) {
            return undefined;
        }
        const { address } = availableAction;
        let value = request.value;
        switch (address.kind) {
            case 'edit': {
                const option = address.option!;
                if (option.type === 'number') {
                    if (typeof value !== 'number' && typeof value !== 'string') {
                        return undefined;
                    }
                    value = normalizeNumberOption(option, value);
                    if (value === undefined) {
                        return undefined;
                    }
                } else if (option.type === 'enum') {
                    const keys = enumChoiceKeys(option);
                    const choice = option.values.find(candidate => keys.get(candidate.value) === value);
                    if (!choice || !enumValueInRange(option, choice.value)) {
                        return undefined;
                    }
                    value = choice.value;
                } else if (typeof value !== 'string') {
                    return undefined;
                }
                break;
            }
            case 'enableDebugger':
            case 'toggle':
            case 'autoUpdate':
                if (typeof value !== 'boolean' || (address.kind === 'toggle' && value && address.canEnable === false)) {
                    return undefined;
                }
                break;
            case 'adapter':
                if (typeof value !== 'string' || !this.snapshot.header.adapters.some(choice => choice.value === value)) {
                    return undefined;
                }
                break;
            case 'processor':
                if (typeof value !== 'string' || !this.snapshot.header.processors.some(choice => choice.value === value)) {
                    return undefined;
                }
                break;
        }
        return { ...address, value };
    }

    /** Allocates stable opaque identities in separate context, section, field, and action namespaces. */
    private identity(kind: 'context' | 'section' | 'field' | 'action', path: string[]): string {
        const key = settingsIdentity([kind, ...path]);
        let id = this.identities.get(key);
        if (!id) {
            id = `${kind}-${++this.sequence}`;
            this.identities.set(key, id);
        }
        return id;
    }

    /** Keeps field and action identities stable when neighboring entries are removed. */
    private entryIdentity(entry: ITreeItem<CTreeItem>): string {
        let id = this.entryIdentities.get(entry);
        if (!id) {
            id = String(++this.sequence);
            this.entryIdentities.set(entry, id);
        }
        return id;
    }

    /** Resolves adapter and processor choices independently of the recursive section tree. */
    private prepareHeader(context: AdapterSettingsContext, action: RegisterAction): AdapterHeader {
        /** Registers an action belonging to the separate adapter header. */
        const headerAction = (kind: 'adapter' | 'processor' | 'autoUpdate' | 'enableDebugger') => action({ kind, root: '', path: [] }, []);
        const selectedProcessor = context.processors.includes(context.startProcessor)
            ? context.startProcessor : context.processors[0] ?? '';

        return {
            enabled: !!context.debugger,
            toggleDebuggerAction: headerAction('enableDebugger'),
            adapterWarning: context.adapter && !context.adapters.includes(context.adapter)
                ? 'Select a registered debug adapter from drop down' : undefined,
            adapters: context.adapters.map(value => ({ label: value, value })),
            selectedAdapter: context.adapter,
            selectAdapterAction: headerAction('adapter'),
            processors: context.processors.map(value => ({ label: value, value })),
            selectedProcessor,
            showProcessor: context.processors.length > 1,
            selectProcessorAction: context.debugger && context.processors.length > 1 ? headerAction('processor') : undefined,
            autoUpdate: context.autoUpdate,
            autoUpdateAction: headerAction('autoUpdate'),
        };
    }

    /** Projects one section and its descendants, reading its storage container once for all fields. */
    private prepareSection(
        context: AdapterSettingsContext,
        contextId: string,
        branch: UISection[],
        inheritedDisabled: boolean,
        action: RegisterAction,
    ): SettingsSection {
        const section = branch.at(-1)!;
        const identity = branch.map((part, depth) => sectionIdentity(part, depth === 0));
        const root = identity[0];
        const path = identity.slice(1);
        const readOnly = branch.some(part => part.readOnly);
        const disabled = readOnly || inheritedDisabled || section.select === false;
        const canToggle = section.select !== undefined && !inheritedDisabled && !readOnly;
        const children = section.subsections ?? [];
        const sectionNode = readOnly ? undefined : context.debugger?.getSection(sectionStoragePath(branch))?.item;
        const repeatable = section.repeatableOptions;
        const collapsible = section.collapsible ?? true;

        /** Registers a section action using its complete path or a candidate child's path. */
        const sectionAction = (kind: AdapterSettingsAction['kind'], child?: UISection) => {
            const childPath = child ? [...path, sectionIdentity(child)] : path;
            return action({ kind, root, path: childPath, ...(kind === 'toggle' ? { canEnable: section.condition !== false } : {}) }, [root, ...childPath]);
        };
        const needsRules = section.options.some(option => option.condition !== undefined || option.validation !== undefined);
        const entryRows = new Map<ITreeItem<CTreeItem>, Record<string, unknown>>();
        if (needsRules) {
            for (const node of optionSiblingEntries(sectionNode)) {
                const row = node.toObject() as Record<string, unknown>;
                for (const option of section.options) {
                    resolveNumericField(row, option);
                }
                entryRows.set(node, row);
            }
        }
        const siblings = Array.from(entryRows.values());

        /** Projects the fields for the section or one concrete entry. */
        const prepareFields = (fieldPath: string[], entry?: ITreeItem<CTreeItem>) => section.options.flatMap(option => {
            const fieldIdentity = [...fieldPath, option['yml-node'], option.pname ?? ''];
            let valueNode = entry ?? sectionNode;
            if (valueNode?.isSequence()) {
                valueNode = valueNode.getChildren().find(candidate => !option.pname || candidate.getValue('pname') === option.pname);
            }
            const row = valueNode && entryRows.get(valueNode);
            const state = resolveOptionState(option, {
                entry: row ?? {}, siblings, value: row?.[option['yml-node']],
            });
            if (!state.visible) {
                return [];
            }
            const processor = section['pname-options'] !== undefined && context.processors.length > 1 ? option.pname || undefined : undefined;

            /** Registers a field action without exposing its storage address to the webview. */
            const fieldAction = (kind: 'edit' | 'browse' | 'open') => readOnly ? undefined : action({ kind, root, path, option, entry }, fieldIdentity);
            const base: SettingsFieldBase = {
                id: this.identity('field', [contextId, ...fieldIdentity]),
                label: option.name,
                description: option.description,
                processor,
                warning: state.warning,
                disabled,
                editAction: disabled ? undefined : fieldAction('edit'),
            };
            return this.prepareField(option, valueNode, base, fieldAction);
        });

        const entrySections = repeatable ? optionSequenceEntries(sectionNode).map((entry, index): SettingsSection => {
            const entryPath = [...identity, this.entryIdentity(entry)];
            return {
                id: this.identity('section', [contextId, ...entryPath]),
                label: `${section.section ? `${section.section} entry` : 'Entry'} ${index + 1}`,
                disabled,
                removeAction: disabled ? undefined : action({ kind: 'removeEntry', root, path, entry }, entryPath),
                addActions: [],
                childrenLayout: 'content',
                collapsible,
                fields: prepareFields(entryPath, entry),
                children: [],
            };
        }) : undefined;
        const canAppend = repeatable && !disabled && branch.every(part => part.condition !== false) && canAppendOptionEntry(sectionNode);

        return {
            id: this.identity('section', [contextId, ...identity]),
            label: section.section ?? '',
            description: section.description,
            warning: section.warning,
            disabled,
            selected: section.select,
            toggleAction: canToggle
                && (section.condition !== false || section.select)
                && (sectionYamlNodeName(section) || (branch.length > 1 && section.id)) ? sectionAction('toggle') : undefined,
            removeAction: section.usage === 'used' && !readOnly ? sectionAction('remove') : undefined,
            appendAction: canAppend ? sectionAction('appendEntry') : undefined,
            addActions: disabled ? [] : children.filter(child => child.usage === 'available' && !child.readOnly).map(child => ({
                label: child.section || 'Unnamed section', action: sectionAction('add', child),
            })),
            childCount: children.some(child => child.usage !== undefined)
                ? children.filter(child => child.usage === 'used').length : undefined,
            childrenLayout: repeatable ? 'content' : section['subsections-layout'] ?? 'content',
            collapsible: !repeatable && collapsible,
            fields: repeatable ? [] : prepareFields(identity),
            children: entrySections ?? children.filter(child => readOnly || child.usage !== 'available' || child.readOnly)
                .map(child => this.prepareSection(context, contextId, [...branch, child], disabled, action)),
        };
    }

    /** Resolves type-specific display values and file actions from common field presentation data. */
    private prepareField(
        option: UISectionChildren,
        valueNode: ITreeItem<CTreeItem> | undefined,
        base: SettingsFieldBase,
        action: (kind: 'edit' | 'browse' | 'open') => string | undefined,
    ): SettingsField {
        const raw = valueNode?.getValue(option['yml-node']);
        switch (option.type) {
            case 'number': {
                const value = readNumberOption(option, raw);
                return { ...base, type: 'number', value, format: option.format, min: option.range?.[0], max: option.range?.[1] } satisfies SettingsField;
            }
            case 'enum': {
                const scalar = valueNode?.getChild(option['yml-node'])?.toObject() ?? raw ?? option.default ?? '';
                const current = typeof scalar === 'boolean' || typeof scalar === 'number' ? scalar : String(scalar);
                const keys = enumChoiceKeys(option);
                const value = keys.get(current) ?? String(current);
                const choices = option.values.filter(choice => enumValueInRange(option, choice.value));
                let warning = base.warning;
                if (!warning && !choices.some(choice => keys.get(choice.value) === value)) {
                    warning = option.values.some(choice => keys.get(choice.value) === value)
                        ? `Value outside the allowed range: ${current}` : `Unknown value: ${current}`;
                }
                return {
                    ...base, type: 'enum', value,
                    choices: choices.map(choice => ({ label: choice.name, value: keys.get(choice.value)!, description: choice.description })),
                    warning,
                } satisfies SettingsField;
            }
            case 'file': {
                const value = raw ?? option.default ?? '';
                return {
                    ...base, type: 'file', value,
                    browseAction: base.disabled ? undefined : action('browse'),
                    openAction: value ? action('open') : undefined,
                } satisfies SettingsField;
            }
            case 'string': return { ...base, type: 'string', value: raw ?? option.default ?? '' } satisfies SettingsField;
        }
    }
}
