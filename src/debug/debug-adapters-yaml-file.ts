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

import { constructor } from '@open-cmsis-pack/cmsis-common/constructor';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';
import { ITreeItem, CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { CTreeItemYamlFile, ITreeItemFile } from '@open-cmsis-pack/cmsis-common/tree-item-file';
import { Optional } from '@open-cmsis-pack/cmsis-common/type-helper';
import { DEBUG_ADAPTERS_YAML_FILE_PATH } from '../manifest';
import { resolveSectionYamlBinding, type UISectionYamlNode } from './section-yaml-binding';
import type { PathType } from '../views/manage-solution/types';

export type { UISectionYamlNode } from './section-yaml-binding';

export type UIOption<T extends string, V> = {
    name: string;                                   //Label text for the option in the user interface.
    description?: string;                           //Hover over text.
    'yml-node': string;                             //Name of the node in the csolution file under debugger: section.
    type: T;                                        //Type of the option [number, enum, string, file]
    condition?: boolean | string;                   // Show the option when its row-scoped expression returns true.
    validation?: boolean | string;                  // Validate the stored value when the option is visible.
    'validation-message'?: string;                  // Diagnostic displayed when validation fails.
    pname?: string;                                 //If present, the option is pname based. Then the same property will be created for each pname instance.
    'path-type'?: PathType;                         //If the type is file, indicates if the path is absolute or relative to the solution file directory. Default is relative.
} & V;

/** Scalar that a registry option can store in debugger settings. */
export type DebugAdapterOptionValue = string | number | boolean;

export type UIEnumValue = {
    name: string;                                   //Label text for the enum value in the user interface.
    value: DebugAdapterOptionValue;                         //Actual value to be used in the csolution file.
    description?: string;                           //Hover over text.
}

export type UISectionChildren =
    UIOption<'number', {
        range?: [number, number];
        scale?: number;
        default?: number | string; // A hex literal supplies the initial radix.
        format?: 'decimal' | 'hex';
    }> |
    UIOption<'enum', {
        values: UIEnumValue[];
        range?: [number, number];
        default?: DebugAdapterOptionValue;
    }> |
    UIOption<'string', {
        default?: string;
    }> |
    UIOption<'file', {
        default?: string;
    }>;

/** Describes a settings section at any depth, including optional switches and dynamic children. */
export type UISection = {
    id?: string;                       // Stable identity within the parent, falling back to the YAML node or label.
    layoutId?: string;                 // Generated identity for a layout-only section, independent of YAML storage.
    section: string | null;             // Empty or null labels leave the section's content visible without a heading.
    description?: string;               // Hover over text.
    warning?: string;                   // Constraint tooltip, including when disabled; active sections also show a warning icon.
    readOnly?: boolean;                 // Host-resolved state when expressions cannot provide a safe storage location.
    repeatableOptions?: boolean;        // Host-resolved options-only sequence with one set of fields per YAML entry.
    condition?: boolean | string;       // Host expression controlling availability, resolved before presentation.
    'condition-message'?: string;       // Warning shown for configured sections whose condition is false.
    'yml-node'?: UISectionYamlNode;                // Map key or marker identifying this section in a YAML sequence.
    select?: boolean;                   // If present, the section can be enabled. Applies to all options.
    collapsible?: boolean;              // Content sections can be collapsed unless explicitly false or unlabeled.
    usage?: 'fixed' | 'addable' | 'added' | 'available' | 'used';
    'subsections-layout'?: 'navigation' | 'content';
    options: UISectionChildren[];       // List of available options.
    'pname-options'?: boolean;          // Indicates if the option is pname based. Then the same property will be created for each pname instance.
    subsections?: UISection[];         // Nested settings sections supplied by the backend.
}

/** Registry values can be supplied by expressions before the section model is compiled. */
export type RegistryValue<T> = string | (T extends UIEnumValue
    ? DebugAdapterOptionValue | Pick<T, 'value'> | Pick<T, 'name'> | T
    : T extends object ? { [K in keyof T]: RegistryValue<T[K]> } : T);

/** Checks static storage instructions immediately and defers expression-dependent bindings to expansion. */
export function validateLiteralBindings(sections: RegistryValue<UISection[]>): void {
    if (!Array.isArray(sections)) {
        return;
    }
    for (const section of sections) {
        if (typeof section === 'string') {
            continue;
        }
        const binding = section['yml-node'];
        if (binding !== undefined && !JSON.stringify(binding).includes('${{')) {
            resolveSectionYamlBinding(binding as UISectionYamlNode);
        }
        if (section.subsections) {
            validateLiteralBindings(section.subsections);
        }
    }
}

export interface DebugAdapter {
    name: string,
    aliasName?: string[],
    template?: string,
    defaults?: Record<string, unknown>,
    'user-interface'?: RegistryValue<UISection[]>,
}

export interface DebugAdaptersYamlFile extends ITreeItemFile {
    listAdapterNames(): string[];
    readonly debugAdapters: DebugAdapter[];
    getAdapterByName(name?: string): DebugAdapter | undefined;
};

class DebugAdaptersYamlFileImpl extends CTreeItemYamlFile implements DebugAdaptersYamlFile {
    constructor(fileName?: string) {
        super(fileName);
        this.readOnly = true;
    }

    public get debugAdapters(): DebugAdapter[] {
        return this.rootItem
            ?.getGrandChildren('debug-adapters')
            ?.map(DebugAdaptersYamlFileImpl.toAdapter)
            ?.filter(adapter => adapter !== undefined) ?? [];
    }

    public listAdapterNames(): string[] {
        return this.debugAdapters.map(adapter => adapter.name);
    }

    protected static toAdapter(item: ITreeItem<CTreeItem>): Optional<DebugAdapter> {
        const name = item.getChild('name')?.getValueAsString();
        const aliasName = item.getChild('alias-name')?.getValuesAsArray();
        const template = item.getChild('template')?.getValueAsString();
        const defaults = item.getChild('defaults');
        const ui = item.getChild('user-interface')?.toObject() as RegistryValue<UISection[]> | undefined;

        validateLiteralBindings(ui ?? []);
        if (name && template) {
            return {
                name,
                aliasName,
                template,
                ...(defaults?.isMap() && { defaults: defaults.toObject() as Record<string, unknown> }),
                'user-interface': ui
            };
        }
        return undefined;
    }

    protected static matchAdapterByName(adapter: DebugAdapter, name: string) {
        return adapter.name === name || adapter.aliasName?.includes(name) === true;
    }

    public getAdapterByName(name?: string) {
        if (!name) {
            return undefined;
        }
        const adapterItem = this.debugAdapters
            .find(adapter => DebugAdaptersYamlFileImpl.matchAdapterByName(adapter, name));
        return adapterItem;
    }
};

export const DebugAdaptersYamlFile = constructor<typeof DebugAdaptersYamlFileImpl, DebugAdaptersYamlFile>(DebugAdaptersYamlFileImpl);


export async function loadDebugAdaptersYml(): Promise<DebugAdaptersYamlFile | undefined> {
    const debugAdaptersYmlFile = new DebugAdaptersYamlFile();
    const result = await debugAdaptersYmlFile.load(DEBUG_ADAPTERS_YAML_FILE_PATH);
    if (result === ETextFileResult.Error || result === ETextFileResult.NotExists) {
        console.error('Failed to load debug-adapters.yml file!', DEBUG_ADAPTERS_YAML_FILE_PATH);
        return undefined;
    }
    return debugAdaptersYmlFile;
}
