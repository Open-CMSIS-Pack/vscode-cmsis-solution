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

import { ETreeItemKind, type CTreeItem, type ITreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { CTreeItemWrap } from '@open-cmsis-pack/cmsis-common/tree-item-wrapper';
import { DebuggerWrap, type SectionPathSegment } from '../solutions/files/csolution-wrap';
import { type DebugAdapterOptionValue, RegistryValue, UISection, validateLiteralBindings } from './debug-adapters-yaml-file';
import { enumValueInRange, isHexNumber, storedOptionDefault } from './debug-adapter-options';
import { resolveSectionYamlBinding, sectionYamlNodeName, sectionStoragePath } from './section-yaml-binding';
import { configWithDefaults, effectiveDebugConfiguration, expandAdapterSections, templateDevice, templateProcessors, visibleOptionDefaults, type DeviceWithTrace } from './debug-adapter-templates';

export { sectionYamlPath } from './section-yaml-binding';

/** Internal compilation of declarative section storage. */
type DebugAdapterSectionDefinition = {
    ui: UISection;
    subsections?: DebugAdapterSectionDefinition[];
    switch?: {
        read: (section: CTreeItemWrap) => boolean;
        write: (section: CTreeItemWrap, enabled: boolean) => void;
    };
    dynamic?: {
        kind: 'map' | 'sequence';
        types: DebugAdapterSectionDefinition[];
    };
};

/** Resolves the identity used in section messages, retaining legacy root label normalization. */
export function sectionIdentity(section: UISection, root = false): string {
    const label = section.section ?? '';
    return section.id ?? sectionYamlNodeName(section) ?? section.layoutId ?? (root ? label.toLocaleLowerCase() : label);
}

/** Returns editable maps in storage order, including an older single-map representation. */
export function optionSequenceEntries(container: ITreeItem<CTreeItem> | undefined): ITreeItem<CTreeItem>[] {
    if (container?.isMap()) {
        return [container];
    }
    return container?.isSequence() ? container.getChildren().filter(entry => entry.isMap()) : [];
}

/** Returns the maps sharing the current sequence, or the standalone section map. */
export function optionSiblingEntries(node: ITreeItem<CTreeItem> | undefined): ITreeItem<CTreeItem>[] {
    const parent = node?.getParent();
    return optionSequenceEntries(parent?.isSequence() && node?.isMap() ? parent : node);
}

/** Allows creating an absent sequence or appending to an existing collection. */
export function canAppendOptionEntry(container: ITreeItem<CTreeItem> | undefined): boolean {
    return !container || container.isMap() || container.isSequence() || container.toObject() === null;
}

/** Builds section UI and applies edits through the existing debugger tree without replacing YAML subtrees. */
export class DebugAdapterSections {
    /** Compiles registry descriptions; debugger access follows the owning target set. */
    constructor(
        private readonly declarations: RegistryValue<UISection[]>,
        private readonly getDebugger: () => DebuggerWrap | undefined,
        private readonly ensureDebugger: () => DebuggerWrap,
        private readonly device?: DeviceWithTrace,
        private readonly processorNames?: readonly string[],
        private readonly overrides?: Record<string, DebugAdapterOptionValue>,
        private readonly defaults?: Record<string, unknown>,
    ) {
        validateLiteralBindings(declarations);
    }

    /** Resolves declarations against the current debugger or an explicitly supplied initial configuration. */
    public resolvedSections(config = this.getDebugger()?.settingsConfiguration ?? {}): UISection[] {
        return expandAdapterSections(this.declarations, {
            config: config as Record<string, unknown>,
            device: templateDevice(this.device),
            processors: templateProcessors(this.device, this.processorNames),
        }, this.getDebugger(), this.overrides, this.processorNames, this.defaults);
    }

    /** Rebuilds conditions and projections from the latest in-memory debugger tree. */
    private compileDefinitions(sections = this.resolvedSections()): DebugAdapterSectionDefinition[] {
        /** Checks concrete identities after capability expansion. */
        const validate = (siblings: UISection[], root: boolean): void => {
            const identities = new Set<string>();
            for (const section of siblings) {
                const identity = sectionIdentity(section, root);
                if (identities.has(identity)) {
                    throw new Error(`Duplicate section identity: ${identity}`);
                }
                identities.add(identity);
                const fields = new Set<string>();
                for (const option of section.options) {
                    const field = JSON.stringify([option['yml-node'], option.pname ?? '']);
                    if (fields.has(field)) {
                        throw new Error(`Duplicate field identity in section: ${identity}`);
                    }
                    fields.add(field);
                }
                validate(section.subsections ?? [], false);
            }
        };
        validate(sections, true);
        return sections.map(ui => this.fromUI(ui));
    }

    /** Compiles declarative instructions into generic tree operations, independently of section names. */
    private fromUI(ui: UISection): DebugAdapterSectionDefinition {
        const binding = ui['yml-node'] === undefined ? undefined : resolveSectionYamlBinding(ui['yml-node']);
        const children = ui.subsections?.map(child => this.fromUI(child));
        const dynamic = children?.filter(child => child.ui.usage !== undefined) ?? [];
        const select = binding?.select;
        return {
            ui,
            subsections: children?.filter(child => child.ui.usage === undefined),
            ...(dynamic.length ? { dynamic: { kind: binding?.kind ?? 'map', types: dynamic } } : {}),
            ...(select ? {
                switch: {
                    read: section => {
                        const value = section.getValue(select.node);
                        return value !== undefined && select.selected.includes(value);
                    },
                    write: (section, enabled) => {
                        section.setValue(select.node, (enabled ? select.selected : select.unselected)[0]);
                    },
                },
            } : {}),
        };
    }

    /** Reads current switches, configured children, and add choices without mutating the debugger tree. */
    public get sections(): UISection[] {
        return this.presentSections(this.resolvedSections());
    }

    /** Reads switches and availability for an already expanded set of declarations. */
    public presentSections(sections: UISection[]): UISection[] {
        return this.compileDefinitions(sections)
            .filter(definition => definition.ui.readOnly || definition.ui.condition !== false || this.node([definition]))
            .map(definition => this.toUI([definition]));
    }

    /** Resolves a configured section at any depth; unconfigured dynamic templates cannot be edited. */
    private findBranch(root: string, path: string[]): DebugAdapterSectionDefinition[] | undefined {
        let definition = this.compileDefinitions().find(candidate => sectionIdentity(candidate.ui, true) === root);
        if (!definition) {
            return undefined;
        }
        const branch = [definition];
        for (const id of path) {
            definition = this.children(branch).find(candidate => sectionIdentity(candidate.ui) === id);
            if (!definition) {
                return undefined;
            }
            branch.push(definition);
        }
        return branch.some(part => part.ui.readOnly) ? undefined : branch;
    }

    /** Creates an allowed dynamic child once, applying typed defaults and its optional switch binding. */
    public add(root: string, path: string[]): void {
        if (path.length === 0) {
            return;
        }
        const parent = this.findBranch(root, path.slice(0, -1));
        const dynamic = parent?.at(-1)?.dynamic;
        if (!parent || !dynamic) {
            return;
        }
        if (parent.some(part => part.ui.condition === false)) {
            return;
        }

        const definition = dynamic.types.find(candidate => sectionIdentity(candidate.ui) === path.at(-1) && candidate.ui.usage === 'available' && candidate.ui.condition !== false);
        if (!definition || this.node([...parent, definition])) {
            return;
        }

        const parentNode = this.ensureBranch(parent);
        if (!(dynamic.kind === 'sequence' ? parentNode?.item?.isSequence() : parentNode?.item?.isMap())) {
            return;
        }
        const branch = [...parent, definition];
        const node = this.ensureBranch(branch);
        if (!node) {
            return;
        }
        if (definition.ui.select !== undefined) {
            definition.switch?.write(node, true);
        }
        this.applyDefaults(branch);
    }

    /** Removes only explicitly removable children and prunes an empty dynamic container. */
    public remove(root: string, path: string[]): void {
        const branch = path.length > 0 ? this.findBranch(root, path) : undefined;
        const ui = branch?.at(-1)?.ui;
        if (!branch || ui?.usage === undefined || !(ui['yml-node'] ?? ui.id)) {
            return;
        }
        const node = this.node(branch);
        if (!node) {
            return;
        }
        node.remove();
        const parent = branch.slice(0, -1);
        const parentNode = this.node(parent);
        if (parent.at(-1)?.dynamic && parentNode?.item?.getChildren().length === 0) {
            parentNode.remove();
        }
        this.pruneSelectorGroups(branch);
    }

    /** Appends a map using the current option defaults and preserves older single-map settings. */
    public appendEntry(root: string, path: string[]): void {
        const branch = this.findBranch(root, path);
        if (!branch?.at(-1)?.ui.repeatableOptions || branch.some(part => part.ui.condition === false)) {
            return;
        }
        if (!canAppendOptionEntry(this.node(branch)?.item)) {
            return;
        }

        const container = this.ensureBranch(branch)?.item;
        if (!container || !canAppendOptionEntry(container)) {
            return;
        }
        if (container.isMap()) {
            const fields = container.getChildren();
            container.removeChildrenNotInTags([]);
            const legacyEntry = container.createChild('-').setKind(ETreeItemKind.Map);
            fields.forEach(field => legacyEntry.addChild(field.clone(legacyEntry)));
        }
        container.setKind(ETreeItemKind.Sequence).setText(undefined);
        const entry = container.createChild('-').setKind(ETreeItemKind.Map);
        this.applyDefaults(branch, entry);
    }

    /** Removes the specified map and prunes the option sequence when it is empty. */
    public removeEntry(root: string, path: string[], entry: ITreeItem<CTreeItem>): void {
        const branch = this.findBranch(root, path);
        if (!branch?.at(-1)?.ui.repeatableOptions) {
            return;
        }
        const container = this.node(branch)?.item;
        if (!container || !optionSequenceEntries(container).includes(entry)) {
            return;
        }
        new CTreeItemWrap(entry).remove();
        if (container.isSequence() && container.getChildren().length === 0) {
            new CTreeItemWrap(container).remove();
        }
        this.pruneSelectorGroups(branch);
    }

    /** Changes a switch through its binding or creates/removes a section for presence-based switches. */
    public setEnabled(root: string, path: string[], enabled: boolean): void {
        const branch = this.findBranch(root, path);
        const definition = branch?.at(-1);
        if (!branch || !definition) {
            return;
        }
        if (enabled && branch.some(part => part.ui.condition === false)) {
            return;
        }
        if (definition.ui.select === undefined || !(definition.ui['yml-node'] ?? definition.ui.id)) {
            return;
        }
        const existing = this.node(branch);
        if (definition.switch) {
            const node = existing ?? this.ensureBranch(branch);
            if (node) {
                definition.switch.write(node, enabled);
                if (!existing) {
                    this.applyDefaults(branch);
                }
            }
        } else if (!enabled && existing) {
            this.getDebugger()?.removeSection(this.yamlPath(branch));
            this.pruneSelectorGroups(branch);
        } else if (enabled && !existing) {
            this.ensureBranch(branch);
            this.applyDefaults(branch);
        }
    }

    /** Prunes selector-only ancestor entries and their empty sequences after a child is removed. */
    private pruneSelectorGroups(branch: DebugAdapterSectionDefinition[]): void {
        let sequence: ITreeItem<CTreeItem> | undefined;
        for (let depth = branch.length - 1; depth > 0; depth--) {
            const ui = branch[depth - 1].ui;
            if (ui.select !== undefined || ui.usage !== undefined) {
                break;
            }

            const node = this.node(branch.slice(0, depth));
            const item = node?.item;
            if (!item || !node) {
                continue;
            }
            if (item === sequence && item.getChildren().length === 0) {
                node.remove();
                continue;
            }

            const binding = ui['yml-node'];
            const parent = item.getParent();
            if (typeof binding !== 'object' || !('value' in binding)) {
                continue;
            }
            const isSequenceEntry = parent?.isSequence() && item.isMap();
            if (isSequenceEntry && item.getChildren().every(field => field.getTag() === binding.name)) {
                node.remove();
                sequence = parent;
            }
        }
    }

    /** Validates and writes an option in storage units, preserving sibling fields and processor entries. */
    public setParameter(root: string, path: string[], key: string, value: DebugAdapterOptionValue, pname?: string, entry?: ITreeItem<CTreeItem>): void {
        const branch = this.findBranch(root, path);
        const definition = branch?.at(-1);
        const option = definition?.ui.options.find(candidate => candidate['yml-node'] === key && (!pname || candidate.pname === pname));
        if (!branch || !definition || !option) {
            return;
        }
        if (typeof value === 'boolean' && option.type !== 'enum') {
            return;
        }
        if (option.type === 'enum' && !enumValueInRange(option, value)) {
            return;
        }
        if (option.type === 'number' && value === '') {
            const existing = this.node(branch)?.item;
            if (definition.ui.repeatableOptions) {
                if (entry && optionSequenceEntries(existing).includes(entry)) {
                    entry.removeChild(entry.getChild(key));
                }
                return;
            }
            if (!existing) {
                return;
            }
            if (existing.isMap()) {
                const owner = existing.getValue('pname');
                if (!existing.getChild(key) || (pname && owner && owner !== pname)) {
                    return;
                }
            }

            // A legacy map can supply the same value to several processors until the first edit.
            const container = this.ensureBranch(branch)?.item;
            for (const target of optionSequenceEntries(container)) {
                const processor = target.getValue('pname');
                if (!pname || processor === pname || (container?.isMap() && !processor)) {
                    target.removeChild(target.getChild(key));
                }
            }
            return;
        }
        const storedValue = option.type === 'number' && !isHexNumber(value) ? Number(value) : value;
        if (option.type === 'number') {
            const numericValue = Number(storedValue);
            const scale = option.scale ?? 1;
            const displayValue = numericValue / scale;
            if (!Number.isFinite(numericValue) || (option.range && (displayValue < option.range[0] || displayValue > option.range[1]))) {
                return;
            }
        }
        if (definition.ui.repeatableOptions) {
            if (entry && optionSequenceEntries(this.node(branch)?.item).includes(entry)) {
                entry.createChild(key, true).fromObject(storedValue);
            }
            return;
        }
        const exists = !!this.node(branch);
        this.ensureBranch(branch);
        this.ensureDebugger().setSectionParameter(this.yamlPath(branch), key, storedValue, pname);
        if (!exists) {
            this.applyDefaults(branch);
        }
    }

    /** Reads static children and instantiated dynamic types, including types currently unavailable for adding. */
    private children(branch: DebugAdapterSectionDefinition[]): DebugAdapterSectionDefinition[] {
        const definition = branch.at(-1)!;
        const children = definition.subsections ?? definition.ui.subsections?.map(ui => ({ ui })) ?? [];
        const container = this.node(branch)?.item;
        const dynamic = definition.dynamic;
        const validContainer = dynamic?.kind === 'sequence' ? container?.isSequence() : container?.isMap();
        const instances = validContainer ? dynamic?.types.filter(candidate => !!this.node([...branch, candidate])) ?? [] : [];
        return [...children.filter(child => child.ui.readOnly || child.ui.condition !== false || this.node([...branch, child])), ...instances];
    }

    /** Projects backend definitions into plain UI data, keeping callbacks and templates out of webview messages. */
    private toUI(branch: DebugAdapterSectionDefinition[]): UISection {
        const definition = branch.at(-1)!;
        const ui = { ...definition.ui };
        const children = this.children(branch);
        const node = this.node(branch);
        if (ui.usage !== undefined) {
            ui.usage = node ? 'used' : 'available';
        }
        if (ui.select !== undefined) {
            ui.select = !!node && (definition.switch ? definition.switch.read(node) : true);
        }
        if (ui.subsections !== undefined || definition.subsections !== undefined || definition.dynamic) {
            const declaredCandidates = definition.dynamic?.types.filter(child => child.ui.usage !== undefined
                && child.ui.usage === 'available' && child.ui.condition !== false && !children.includes(child)) ?? [];
            ui.subsections = [...children, ...declaredCandidates].map(child => this.toUI([...branch, child]));
        }
        return ui;
    }

    /** Resolves a branch using the debugger wrapper's generic map and sequence traversal. */
    private node(branch: DebugAdapterSectionDefinition[]): CTreeItemWrap | undefined {
        return branch.some(part => part.ui.readOnly) ? undefined : this.getDebugger()?.getSection(this.yamlPath(branch));
    }

    /** Computes the storage path independently of display labels and dynamic type identities. */
    private yamlPath(branch: DebugAdapterSectionDefinition[]): SectionPathSegment[] {
        return sectionStoragePath(branch.map(definition => definition.ui));
    }

    /** Migrates a marked map intact or copies shared fields to each declared selector. */
    private migrateMap(item: ITreeItem<CTreeItem>, selectors: { name: string; value?: unknown }[]): void {
        if (!selectors.length) {
            return;
        }
        const fields = item.getChildren();
        const marked = selectors.some(selector => item.getChild(selector.name));
        item.removeChildrenNotInTags([]);
        item.setKind(ETreeItemKind.Sequence).setText(undefined);

        for (const selector of selectors) {
            const entry = item.createChild('-').setKind(ETreeItemKind.Map);
            fields.forEach(field => entry.addChild(field.clone(entry)));
            if (marked) {
                break;
            }
            if (selector.value != null && selector.value !== '') {
                entry.createChild(selector.name).fromObject(selector.value);
            }
        }
    }

    /** Creates containers in the required shape, migrating shared maps when multiple processors are used. */
    private ensureBranch(branch: DebugAdapterSectionDefinition[]): CTreeItemWrap | undefined {
        const debuggerWrap = this.ensureDebugger();
        let node: CTreeItemWrap | undefined;
        for (let depth = 1; depth <= branch.length; depth++) {
            const current = branch.slice(0, depth);
            const path = this.yamlPath(current);
            const existing = debuggerWrap.getSection(path);
            node = existing ?? debuggerWrap.getSection(path, true);
            const definition = current.at(-1)!;
            const processorNames = new Set(definition.ui.options.map(option => option.pname).filter(Boolean));
            const multipleProcessors = definition.ui['pname-options'] !== undefined && processorNames.size > 1;
            if (!existing) {
                const binding = definition.ui['yml-node'];
                const sequence = (binding !== undefined && resolveSectionYamlBinding(binding).kind === 'sequence')
                    || definition.dynamic?.kind === 'sequence' || multipleProcessors;
                node?.item?.setKind(sequence ? ETreeItemKind.Sequence : ETreeItemKind.Map).setText(undefined);
            } else if (multipleProcessors && node?.item?.isMap()) {
                this.migrateMap(node.item, Array.from(processorNames, value => ({ name: 'pname', value })));
            } else if (node?.item?.isMap() && definition.ui['yml-node'] !== undefined
                && resolveSectionYamlBinding(definition.ui['yml-node']).kind === 'sequence') {
                const selectors = (definition.subsections ?? []).flatMap(child => {
                    const binding = child.ui['yml-node'];
                    return typeof binding === 'object' && binding.optional && 'value' in binding ? [binding] : [];
                });
                this.migrateMap(node.item, selectors);
            }
        }
        return node;
    }

    /** Identifies static branches with initial values, without materializing empty or optional children. */
    private hasInitialValues(definition: DebugAdapterSectionDefinition): boolean {
        const { ui, subsections } = definition;
        if (ui.readOnly || ui.condition === false || ui.select === false) {
            return false;
        }
        const hasOptionDefaults = !ui.repeatableOptions && ui.options.some(option => storedOptionDefault(option) !== undefined);
        return ui.select === true || hasOptionDefaults || !!subsections?.some(child => this.hasInitialValues(child));
    }

    /** Fills missing fields and initializes static children, retaining values in shared layout containers. */
    private applyDefaults(branch: DebugAdapterSectionDefinition[], entry?: ITreeItem<CTreeItem>): void {
        if (!entry && branch.at(-1)!.ui.repeatableOptions) {
            return;
        }
        const debuggerWrap = this.ensureDebugger();
        const path = this.yamlPath(branch);
        const container = debuggerWrap.getSection(path)?.item;
        if (!container) {
            return;
        }

        const options = branch.at(-1)!.ui.options;
        const sequence = container.isSequence();
        const nodes = optionSiblingEntries(container);
        const rows = nodes.map(node => (node.toObject() ?? {}) as Record<string, unknown>);
        if (sequence && !entry) {
            for (const option of options) {
                if (option.default !== undefined && !rows.some(row => !option.pname || row.pname === option.pname)) {
                    rows.push(option.pname ? { pname: option.pname } : {});
                }
            }
        }
        const config = options.some(option => typeof option.condition === 'string' && option.default !== undefined)
            ? configWithDefaults(effectiveDebugConfiguration(this.resolvedSections(), debuggerWrap.settingsConfiguration), this.defaults) : undefined;
        const defaults = visibleOptionDefaults(rows.map((stored, index) => ({
            stored,
            options: sequence ? options.filter(option => !option.pname || option.pname === stored.pname) : options,
            initialize: sequence ? !entry || nodes[index] === entry : nodes[index] === container,
        })), config);
        for (const [index, values] of defaults.entries()) {
            if (Object.keys(values).length === 0) {
                continue;
            }
            const target = nodes[index] ?? container.createChild('-').fromObject(rows[index]);
            for (const [key, value] of Object.entries(values)) {
                target.createChild(key).fromObject(value);
            }
        }

        for (const child of branch.at(-1)!.subsections ?? []) {
            if (!this.hasInitialValues(child)) {
                continue;
            }
            const childBranch = [...branch, child];
            const sharesParentStorage = this.yamlPath(childBranch).length === path.length;
            if (sharesParentStorage || !this.node(childBranch)) {
                const node = this.ensureBranch(childBranch);
                if (node && child.ui.select === true) {
                    child.switch?.write(node, true);
                }
                this.applyDefaults(childBranch);
            }
        }
    }
}
