/**
 * Copyright 2024-2026 Arm Limited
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

import path from 'path';
import * as fs from 'node:fs';
import { DebugAdapter, DebugAdaptersYamlFile, loadDebugAdaptersYml, UISection, UISectionChildren } from '../../debug/debug-adapters-yaml-file';
import { sectionYamlNodeName } from '../../debug/section-yaml-binding';
import { storedOptionDefault } from '../../debug/debug-adapter-options';
import { ETextFileResult } from '@open-cmsis-pack/cmsis-common/text-file';
import { ETreeItemKind } from '@open-cmsis-pack/cmsis-common/tree-item';
import { Optional } from '@open-cmsis-pack/cmsis-common/type-helper';
import { DebuggerWrap, ImageWrap, ProjectRefWrap, TargetSetWrap, TargetTypeWrap } from '../../solutions/files/csolution-wrap';
import { CSolutionYamlFile } from '../../solutions/files/csolution-yaml-file';
import { solutionConfigurationSave } from '../../solutions/edit/project-file-updater';
import { isDeepStrictEqual } from 'node:util';
import { isAutoRefreshOnFileChangeEnabled, SolutionManager } from '../../solutions/solution-manager';
import * as fsUtils from '../../utils/fs-utils';
import { getFileNameNoExt, pathsEqual } from '../../utils/path-utils';
import { extractSuffix, stripTwoExtensions } from '@open-cmsis-pack/cmsis-common/string-utils';
import { CmsisSettingsJsonFile } from './../../global/cmsis-settings-json-file';
import { GenericPropertyList, getSelectedTargetSet, ImageSelection, ProjectSelection, SolutionData, TargetSet, TargetType } from './view/state/manage-solution-state';
import { CsolutionService } from '../../json-rpc/csolution-rpc-client';
import { DebugAdapterSections, sectionIdentity, sectionYamlPath } from '../../debug/debug-adapter-sections';
import type { AdapterSettingsAction, AdapterSettingsContext } from './adapter-settings-presenter';

export type CustomDebugAdapterDefaults = { [adapterName: string]: { [propertyName: string]: string | number } };

type TargetConfiguration = {
    debugAdapterName?: string;
    device?: string;
    targetType?: string;
};

type FileStamp = {
    mtimeMs: number;
    size: number;
};

/**
 * Class to connect Csolution model represented by CsolutionYmlFile with ManageSolutionWebviewMain
 */
export class ManageSolutionController {
    private readonly _csolutionYml = new CSolutionYamlFile();
    private readonly _cmsisJsonFile = new CmsisSettingsJsonFile();
    private debugAdaptersYmlFile?: DebugAdaptersYamlFile = undefined;
    private availableCoreNamesCache: string[] = [];
    private defaults?: TargetConfiguration;
    public customDebugAdapterDefaults: CustomDebugAdapterDefaults = {};
    private _csolutionService?: CsolutionService;
    private csolutionFileStamp?: FileStamp | null;
    private cmsisJsonFileStamp?: FileStamp | null;
    private cmsisJsonLoadResult?: ETextFileResult;

    /**
     * Gets the initialized csolution service instance.
     * @throws Error when the service has not been assigned yet.
     */
    public get csolutionService(): CsolutionService {
        if (!this._csolutionService) {
            throw new Error('CsolutionService has not been initialized on ManageSolutionController');
        }
        return this._csolutionService;
    }

    /**
     * Sets the csolution service used for RPC queries.
     */
    public set csolutionService(service: CsolutionService) {
        this._csolutionService = service;
    }
    constructor() {
    }

    /**
     * Gets the in-memory csolution YAML wrapper.
     */
    public get csolutionYml() {
        return this._csolutionYml;
    }

    /**
     * Gets the in-memory cmsis.json wrapper.
     */
    public get cmsisJsonFile() {
        return this._cmsisJsonFile;
    }

    /**
     * Gets the absolute path to the loaded solution file.
     */
    public get solutionPath() {
        return this.csolutionYml.fileName;
    }

    /**
     * Gets the display name of the loaded solution without extension.
     */
    public get solutionName() {
        return getFileNameNoExt(this.solutionPath);
    }

    /**
     * Gets the directory that contains the loaded solution file.
     */
    public get solutionDir() {
        return this.csolutionYml.fileDir;
    }

    /**
     * Replaces build-run defaults without reloading editable solution state.
     */
    public updateDefaults(defaults?: TargetConfiguration): void {
        this.defaults = defaults;
    }

    /**
     * Loads solution content and associated cmsis.json state.
     * @param csolutionPath Optional explicit path to the solution file.
     * @param defaults Optional target configuration from build-run data.
     * @returns Result of loading the csolution file.
     */
    async loadSolution(csolutionPath?: string, defaults?: TargetConfiguration) {

        this.updateDefaults(defaults);
        if (!this.debugAdaptersYmlFile) {
            this.debugAdaptersYmlFile = await loadDebugAdaptersYml();
        }
        const result = await this.csolutionYml.load(csolutionPath);
        this.cmsisJsonFile.solutionPath = this.solutionPath;
        this.cmsisJsonLoadResult = await this.cmsisJsonFile.load();
        this.refreshFileStamps();
        return result;
    }

    /**
     * Saves csolution.yml and cmsis.json files
     * @returns result of saving csolution file
     */
    async saveSolution(solutionManager: SolutionManager): Promise<boolean> {
        return solutionConfigurationSave.runExclusive(() => this.saveSolutionFiles(solutionManager));
    }

    private async saveSolutionFiles(solutionManager: SolutionManager): Promise<boolean> {
        // Software Components can save pack selections to this file while the editor is open.
        // Manage Solution owns target settings, so keep the pack list already saved on disk.
        if (this.csolutionYml.isModified() && this.csolutionYml.exists()) {
            const savedSolution = new CSolutionYamlFile();
            const loadResult = await savedSolution.load(this.solutionPath);
            if (loadResult === ETextFileResult.Error || loadResult === ETextFileResult.NotExists) {
                return false;
            }
            const solution = this.csolutionYml.topItem;
            const editedPacks = solution?.getChild('packs');
            const savedPacks = savedSolution.topItem?.getChild('packs');
            if (solution && !isDeepStrictEqual(editedPacks?.toObject(), savedPacks?.toObject())) {
                if (editedPacks) {
                    solution.removeChild(editedPacks);
                }
                if (savedPacks) {
                    solution.addChild(savedPacks.clone(solution));
                }
            }
        }
        // remove deprecated .cbuild-set.yml file
        const cbuildSetYmlFileName = stripTwoExtensions(this.solutionPath) + '.cbuild-set.yml';
        fsUtils.deleteFileIfExists(cbuildSetYmlFileName);

        const csolution = solutionManager.getCsolution();
        if (!csolution) {
            return false;
        }
        if (!pathsEqual(csolution.solutionPath, this.solutionPath)) {
            // The editor may be closing after another solution has become active.
            // Merge only this solution's target-set settings into the current file.
            const settings = new CmsisSettingsJsonFile(this.cmsisJsonFile.fileName);
            settings.solutionPath = this.solutionPath;
            const settingsResult = await settings.load();
            if (settingsResult === ETextFileResult.Error) {
                return false;
            }
            const targetSet = this.cmsisJsonFile.targetSetMap;
            settings.delete(`targetSet.${settings.solutionDisplayName}`);
            if (targetSet) {
                settings.set(`targetSet.${settings.solutionDisplayName}`, targetSet);
            }
            const savedSettings = await settings.save();
            const savedSolution = await this.csolutionYml.save();
            return savedSettings !== ETextFileResult.Error && savedSolution !== ETextFileResult.Error;
        }
        const userModified = this.csolutionYml.isModified() || this.cmsisJsonFile.isModified();
        let changed = false;
        let saved = true;
        // purge images that refer to non-existing projects (i.e. the project was renamed/deleted)
        this.csolutionYml.purgeAllProjectContexts();

        // directly copy content to global files
        let cmsisJsonRes = ETextFileResult.Unchanged;
        if (this.cmsisJsonLoadResult !== ETextFileResult.Error) {
            const activeTargetTypeName = this.activeTargetTypeName;
            if (activeTargetTypeName) {
                this.cmsisJsonFile.setActiveSelection(activeTargetTypeName, this.activeTargetSetName);
            }
            const saveResult = await this.cmsisJsonFile.save();
            if (saveResult !== ETextFileResult.Error) {
                this.cmsisJsonFileStamp = this.getCurrentFileStamp(this.cmsisJsonFile.fileName);
                cmsisJsonRes = csolution.cmsisJsonFile.copyFrom(this.cmsisJsonFile);
                if (cmsisJsonRes !== ETextFileResult.Unchanged && saveResult === ETextFileResult.Success) {
                    changed = true;
                }
            } else {
                saved = false;
            }
        }
        const solutionRes = await this.csolutionYml.save();
        if (solutionRes === ETextFileResult.Success) {
            this.csolutionFileStamp = this.getCurrentFileStamp(this.csolutionYml.fileName);
            changed = true;
        } else if (solutionRes === ETextFileResult.Error) {
            saved = false;
        }
        if (solutionRes !== ETextFileResult.Error) {
            csolution.csolutionYml.copyFrom(this.csolutionYml);
        }
        if (changed && userModified && saved) {
            if (!isAutoRefreshOnFileChangeEnabled()
                || (cmsisJsonRes === ETextFileResult.Success && solutionRes === ETextFileResult.Unchanged)) {
                await solutionManager.refresh();
            }
        } else if (changed && !saved) {
            solutionManager.markDirty();
        }
        return saved;
    }

    /**
     * Gets the currently active target type wrapper.
     */
    public get activeTargetTypeWrap(): TargetTypeWrap | undefined {
        return this.csolutionYml.getTargetType(this.activeTargetTypeName);
    }

    /**
     * Sets the active target type name in cmsis.json state.
     */
    public set activeTargetTypeName(type: string) {
        this.cmsisJsonFile.activeTargetTypeName = type;
    }

    /**
     * Gets the active target type name from cmsis.json, or falls back to the first solution target.
     */
    public get activeTargetTypeName(): string | undefined {
        return this.cmsisJsonFile.activeTargetTypeName ?? this.csolutionYml.getTargetType()?.name;
    }

    private async ensureActiveTargetTypeNameInKnownTargets(knownTargetNames: string[]): Promise<boolean> {
        const configuredTargetTypeName = this.cmsisJsonFile.activeTargetTypeName;
        const hasConfiguredTargetType = configuredTargetTypeName !== undefined;
        const configuredTargetInvalid = configuredTargetTypeName === ''
            || (configuredTargetTypeName !== undefined && !knownTargetNames.includes(configuredTargetTypeName));

        if (!hasConfiguredTargetType || !configuredTargetInvalid) {
            return false;
        }

        const fallbackTargetTypeName = knownTargetNames[0];
        if (fallbackTargetTypeName) {
            this.activeTargetTypeName = fallbackTargetTypeName;
        } else {
            this.cmsisJsonFile.delete(`targetSet.${this.cmsisJsonFile.solutionDisplayName}.activeTargetType`);
        }

        await this.cmsisJsonFile.save();
        this.cmsisJsonFileStamp = this.getCurrentFileStamp(this.cmsisJsonFile.fileName);
        return true;
    }

    /**
     * Detects external on-disk changes for solution and cmsis.json files
     * using file mtime and size stamps.
     *
     * This complements in-memory dirty checks and helps detect updates done
     * outside the current controller instance.
     */
    public hasExternalFileChanges(): boolean {
        const currentCsolutionFileStamp = this.getCurrentFileStamp(this.csolutionYml.fileName);
        const currentCmsisJsonFileStamp = this.getCurrentFileStamp(this.cmsisJsonFile.fileName);
        const csolutionChanged = this.hasFileStampChanged(this.csolutionFileStamp, currentCsolutionFileStamp);
        const cmsisJsonChanged = this.hasFileStampChanged(this.cmsisJsonFileStamp, currentCmsisJsonFileStamp);

        this.csolutionFileStamp = currentCsolutionFileStamp;
        this.cmsisJsonFileStamp = currentCmsisJsonFileStamp;
        return csolutionChanged || cmsisJsonChanged;
    }

    private refreshFileStamps(): void {
        this.csolutionFileStamp = this.getCurrentFileStamp(this.csolutionYml.fileName);
        this.cmsisJsonFileStamp = this.getCurrentFileStamp(this.cmsisJsonFile.fileName);
    }

    private getCurrentFileStamp(fileName: string): FileStamp | null {
        if (!fileName || !fsUtils.fileExists(fileName)) {
            return null;
        }
        try {
            const stat = fs.statSync(fileName);
            return {
                mtimeMs: stat.mtimeMs,
                size: stat.size,
            };
        } catch {
            return null;
        }
    }

    private hasFileStampChanged(previousStamp: FileStamp | null | undefined, currentStamp: FileStamp | null): boolean {
        if (previousStamp === undefined) {
            return false;
        }
        if (previousStamp === null || currentStamp === null) {
            return previousStamp !== currentStamp;
        }
        return currentStamp.mtimeMs !== previousStamp.mtimeMs
            || currentStamp.size !== previousStamp.size;
    }

    /**
     * Gets the active target set name for the current active target type.
     */
    public get activeTargetSetName(): string | undefined {
        const targetSetIdx = this.cmsisJsonFile.getSelectedSet(this.activeTargetTypeName ?? '');
        return this.activeTargetTypeWrap?.getTargetSetFromIndex(targetSetIdx)?.name;
    };

    /**
     * Gets the active target set wrapper and ensures one exists.
     */
    public get activeTargetSetWrap(): TargetSetWrap {
        let ts = this.getSelectedSetWrap(this.activeTargetTypeWrap);

        if (!ts) {
            ts = this.csolutionYml.ensureTargetTypeAndSet(this.activeTargetTypeName ?? '', this.activeTargetSetName);
        }
        return ts;
    }

    /**
     * Gets the selected target set wrapper for the given target type.
     * @param tt Target type wrapper.
     */
    private getSelectedSetWrap(tt?: TargetTypeWrap): TargetSetWrap | undefined {
        if (!tt) {
            return undefined;
        }
        const targetSetIdx = this.cmsisJsonFile.getSelectedSet(tt?.name ?? '');
        return tt.getTargetSetFromIndex(targetSetIdx);
    }

    /**
     * Sets the active target type/set and updates persisted target set selection.
     * @param targetType Target type name.
     * @param targetSet Optional target set name.
     * @returns True when active selection changed.
     */
    public setActiveTargetSet(targetType: string, targetSet?: string) {
        this.csolutionYml.ensureTargetTypeAndSet(targetType, targetSet);
        const active = this.getActiveTypeAndSetNames();
        if (active.type === targetType && active.set === targetSet) {
            return false;
        }
        this.activeTargetTypeName = targetType;
        const solutionDisplayName = this.cmsisJsonFile.solutionDisplayName;
        if (targetSet) {
            const targetSetIndex = Math.max(0, this.activeTargetTypeWrap?.targetSetNames.indexOf(targetSet) ?? 0);
            this.cmsisJsonFile.set(`targetSet.${solutionDisplayName}.${targetType}`, targetSetIndex);
        } else {
            this.cmsisJsonFile.delete(`targetSet.${solutionDisplayName}.${targetType}`);
        }
        return true;
    }

    /**
     * Gets the currently active target type and target set names.
     */
    public getActiveTypeAndSetNames(): { type: string, set: string } {
        const type = this.activeTargetTypeWrap;
        const set = this.getSelectedSetWrap(type);
        return {
            type: type?.name ?? '',
            set: set?.name ?? ''
        };
    }

    // debugger support
    /**
     * Gets the active debugger wrapper.
     */
    public get activeDebugger() {
        return this.activeTargetSetWrap.debugger;
    }

    /**
     * Gets the resolved active debugger adapter name.
     */
    public get activeDebuggerName() {
        return this.resolvedDebuggerName(this.activeTargetSetWrap.debugger?.name);
    }

    /**
     * Returns official debug adapter name if resolved
     * @param name debugger name or alias
     * @returns debug adapter name if found or supplied name
     */
    public resolvedDebuggerName(name?: string) {
        if (!name) {
            return '';
        }
        // name can be an alias: obtain adapter name
        const adapter = this.debugAdaptersYmlFile?.getAdapterByName(name);
        if (adapter && adapter.name !== name) {
            return adapter.name;
        }
        return name;
    }

    /**
     * Replaces stored debugger name alias to the adapter name (if needed)
     * @param debuggerWrap debugger Wrap to process
     * @returns supplied debuggerWrap
     */
    protected adjustDebuggerName(debuggerWrap?: DebuggerWrap) {
        if (debuggerWrap) {
            const adapterName = this.resolvedDebuggerName(debuggerWrap.name);
            if (adapterName && adapterName !== debuggerWrap.name) {
                debuggerWrap.name = adapterName; // replace alias with adapter name
            }
        }
        return debuggerWrap;
    }

    /**
     * Enables or disables debugger configuration on the active target set.
     * @param enable True to enable debugger, false to remove it.
     * @param name Optional debugger adapter name.
     */
    public enableDebugger(enable: boolean, name?: string) {
        if (enable) {
            this.setSelectedDebugger(name ?? this.defaultDebuggerName);
        } else {
            this.activeTargetSetWrap.debugger?.remove();
        }
    }

    /**
     * Checks whether a debugger UI section is enabled.
     * @param section Section key in debugger configuration.
     */
    public isDebuggerSectionEnabled(section: string): boolean {
        return this.activeTargetSetWrap.ensureDebugger().isSectionEnabled(section);
    }

    /**
     * Toggles a section only when its UI descriptor defines a switch, applying defaults when enabled.
     * @param section Section key in debugger configuration.
     */
    public async toggleDebugAdapterSection(section: string): Promise<void> {
        const uiSection = this.sectionBranch(section, [])?.[0];
        if (uiSection?.select === undefined) {
            return;
        }

        const yamlNode = sectionYamlNodeName(uiSection) ?? section;
        const debuggerWrap = this.activeDebugger;
        if (debuggerWrap?.isSectionEnabled(yamlNode)) {
            debuggerWrap.toggleSection(yamlNode, {});
            return;
        }

        await this.ensureDebugAdapterSection(section);
    }

    /** Loads core information and creates a missing section with defaults, preserving existing field values. */
    public async ensureDebugAdapterSection(section: string): Promise<void> {
        const adapter = this.debugAdaptersYmlFile?.getAdapterByName(this.activeDebuggerName);
        this.customizeDebugAdapterDefaults(adapter);
        await this.getAvailableCoreNames();
        const uiSection = adapter?.['user-interface']?.find(sec => sectionYamlNodeName(sec) === section || sectionIdentity(sec, true) === section);
        const yamlNode = (uiSection && sectionYamlNodeName(uiSection)) ?? section;
        const debuggerWrap = this.activeTargetSetWrap.ensureDebugger();
        if (debuggerWrap.isSectionEnabled(yamlNode)) {
            return;
        }

        const defaults = uiSection ? this.buildSectionDefaults(uiSection, this.usedCoreNames) : {};
        debuggerWrap.toggleSection(yamlNode, defaults);
    }

    /**
     * Gets the default debugger adapter name.
     */
    private get defaultDebuggerName() {
        return this.defaults?.debugAdapterName ||
            this.debugAdaptersYmlFile?.debugAdapters[0]?.name || '';
    }

    /** Resolves the active device, including applicable build-run defaults. */
    private get activeDeviceId(): string | undefined {
        return this.activeTargetTypeWrap?.device ||
            (this.defaults?.targetType === this.activeTargetTypeName ? this.defaults?.device : undefined);
    }

    /** Refreshes stored processor names for an explicit context update, ignoring an obsolete device response. */
    public async getAvailableCoreNames(): Promise<string[]> {
        const device = this.activeDeviceId;
        const info = device ? await this.csolutionService.getDeviceInfo({ id: device }) : undefined;
        if (device === this.activeDeviceId) {
            this.availableCoreNamesCache = info?.device?.processors?.flatMap(processor => processor.name ? [processor.name] : []) ?? [];
        }
        return this.availableCoreNamesCache;
    }

    /**
     * Gets cached available processor core names.
     */
    public get availableCoreNames(): string[] {
        return this.availableCoreNamesCache;
    }

    /**
     * Gets processor core names used by selected projects and active images.
     * Falls back to all device cores when no processor is specified.
     */
    public get usedCoreNames(): string[] {
        const usedCores = new Set<string>();
        const addCore = (core?: string) => {
            if (core && this.availableCoreNames.includes(core)) {
                usedCores.add(core);
            }
        };
        this.collectProjects().filter(project => project.selected).forEach(project => addCore(project.device));
        this.activeTargetSetWrap.imagesOnly.forEach(image => addCore(image.device));
        return usedCores.size > 0 ? [...usedCores] : this.availableCoreNames;
    }

    /**
     * Resolves the processor used to start debugging for the active target set.
     */
    public async getEffectiveStartProcessor(): Promise<string | undefined> {
        const debuggerWrap = this.activeDebugger;
        if (!debuggerWrap) {
            return undefined;
        }

        await this.getAvailableCoreNames();
        const usedCores = this.usedCoreNames;
        const configuredStartProcessor = debuggerWrap.startPname;
        return configuredStartProcessor && usedCores.includes(configuredStartProcessor)
            ? configuredStartProcessor
            : usedCores.at(0);
    }

    /**
     * Adds an image and assigns the effective start processor when available.
     */
    public async addImage(name: string): Promise<ImageWrap> {
        const startProcessor = await this.getEffectiveStartProcessor();
        const image = this.activeTargetSetWrap.addImage(name);
        image.device = startProcessor;
        return image;
    }

    /** Expands processor options throughout the static settings tree. */
    private refreshSections(sections: UISection[], usedCores: string[]): void {
        sections.forEach(section => {
            if (section['pname-options'] !== undefined) {
                section.options = this.expandPnameOptions(section, usedCores);
            }
            this.refreshSections(section.subsections ?? [], usedCores);
        });
    }

    /** Resolves fresh registry declarations so stored states never replace declared initial values. */
    private sectionModel(): DebugAdapterSections {
        const definition = this.debugAdaptersYmlFile?.getAdapterByName(this.activeDebuggerName);
        this.customizeDebugAdapterDefaults(definition);
        this.refreshSections(definition?.['user-interface'] ?? [], this.usedCoreNames);
        return new DebugAdapterSections(
            definition?.['user-interface'] ?? [],
            () => this.activeDebugger,
            () => this.activeTargetSetWrap.ensureDebugger(),
        );
    }

    /** Supplies the host presentation layer with registry-driven sections and the active storage context. */
    public async adapterSettingsContext(autoUpdate: boolean): Promise<AdapterSettingsContext> {
        return {
            identity: [this.solutionPath, this.activeTargetTypeName ?? '', this.activeTargetSetName ?? '', this.activeDebuggerName],
            adapters: this.debugAdaptersYmlFile?.listAdapterNames() ?? [],
            adapter: this.activeDebuggerName, processors: this.usedCoreNames,
            startProcessor: this.activeDebugger?.startPname ?? '', autoUpdate,
            sections: this.sectionModel().sections, debugger: this.activeDebugger,
        };
    }

    /** Applies a resolved generic tree action; the webview owner supplies the undo/redo transaction. */
    public applySettingsAction(action: AdapterSettingsAction): void {
        const model = this.sectionModel();
        switch (action.kind) {
            case 'edit':
                model.setParameter(action.root, action.path, action.option!['yml-node'], action.value as string | number, action.option?.pname);
                break;
            case 'toggle': model.setEnabled(action.root, action.path, action.value as boolean); break;
            case 'add': model.add(action.root, action.path); break;
            case 'remove': model.remove(action.root, action.path); break;
        }
    }

    /** Resolves a displayed section path against the active adapter's descriptors. */
    private sectionBranch(section: string, path: string[]): UISection[] | undefined {
        return this.sectionModel().descriptorBranch(section, path);
    }

    /**
     * Sets a debugger parameter on the active target set.
     * @param section Optional debugger section.
     * @param param Parameter key.
     * @param value Parameter value.
     * @param subsection Optional identity path beneath the root section.
     */
    public setDebuggerParameter(section: string | undefined, param: string, value: string | number, subsection?: string[], pname?: string) {
        if (subsection?.length) {
            if (section) {
                this.sectionModel().setParameter(section, subsection, param, value, pname);
            }
            return;
        }

        this.activeTargetSetWrap.ensureDebugger().setParameter(section, param, value.toString());
    }

    /** Adds an available dynamic subsection using its registered template and YAML binding. */
    public addDebugAdapterSubsection(section: string, subsection: string[]): void {
        this.sectionModel().add(section, subsection);
    }

    /** Removes an explicitly removable subsection without changing unrelated settings. */
    public removeDebugAdapterSubsection(section: string, subsection: string[]): void {
        this.sectionModel().remove(section, subsection);
    }

    /** Applies the section's switch binding while retaining its declared persistence behavior. */
    public setDebugAdapterSubsectionEnabled(section: string, subsection: string[], enabled: boolean): void {
        this.sectionModel().setEnabled(section, subsection, enabled);
    }

    private expandPnameOptions(section: UISection, availableCores: string[]): UISectionChildren[] {
        if (section['pname-options'] === undefined) {
            return section.options;
        }
        if (availableCores.length === 0) {
            return section.options.map(option => ({ ...option, pname: '' }));
        }
        return availableCores.flatMap(core => section.options.map(option => ({ ...option, pname: core })));
    }

    /** Builds section defaults, preserving processor names even when only one core is used. */
    private buildSectionDefaults(section: UISection, availableCores: string[]): Record<string, string | Record<string, string>> {
        const defaults: Record<string, string | Record<string, string>> = {};
        const options = this.expandPnameOptions(section, availableCores);

        if (section['pname-options'] !== undefined) {
            if (availableCores.length > 0) {
                options.forEach(option => {
                    if (option.default !== undefined) {
                        const core = option.pname ?? '';
                        if (!defaults[core]) {
                            defaults[core] = { pname: core };
                        }
                        (defaults[core] as Record<string, string>)[option['yml-node'] as string] = option.default.toString();
                    }
                });
            } else {
                options.forEach(option => {
                    if (option.default !== undefined) {
                        if (!defaults['']) {
                            defaults[''] = {};
                        }
                        (defaults[''] as Record<string, string>)[option['yml-node'] as string] = option.default.toString();
                    }
                });
            }
            return defaults;
        }

        options.forEach(option => {
            if (option.default !== undefined) {
                defaults[option['yml-node'] as string] = option.default.toString();
            }
        });
        return defaults;
    }

    /**
     * Sets a processor-specific debugger parameter, reusing an unambiguous unnamed entry.
     * @param section Optional debugger section.
     * @param pname Processor/core name.
     * @param param Parameter key.
     * @param value Parameter value.
     */
    public async setDebuggerParameterWithPname(section: string | undefined, pname: string, param: string, value: string | number) {
        const availableCoreNames = await this.getAvailableCoreNames();
        if (availableCoreNames.length === 0) {
            const sequence = this.activeTargetSetWrap.ensureDebugger().item
                ?.createChild(section, true)
                ?.setKind(ETreeItemKind.Sequence);
            let child = sequence?.getChildren(true)?.at(0);
            if (!child) {
                child = sequence?.createChild('', true);
            }
            child?.setValue(param, value as string);
        } else {
            const sectionNode = this.activeTargetSetWrap.ensureDebugger().item
                ?.createChild(section, true)
                ?.setKind(ETreeItemKind.Sequence);
            const entries = sectionNode?.getChildren() ?? [];

            const canReuseUnnamedProcessorEntry = () => {
                if (availableCoreNames.length !== 1 || availableCoreNames[0] !== pname) {
                    return false;
                }
                return entries.length === 1 && !entries[0].getValue('pname');
            };

            let processorNode = sectionNode?.getChildByValue('pname', pname);
            if (!processorNode) {
                if (canReuseUnnamedProcessorEntry()) {
                    processorNode = entries[0];
                } else {
                    processorNode = sectionNode?.createChild('-');
                    processorNode?.setKind(ETreeItemKind.Map).setText(undefined);
                }
                processorNode?.setValue('pname', pname);
            }
            processorNode?.setValue(param, value as string);
        }

    }

    /**
     * Build a SolutionData object from a CSolutionYmlFile
     */
    public get solutionData(): SolutionData {
        const { targets, selectedTarget } = this.collectTargets();
        const projects = this.collectProjects();
        const selectedTargetSet = getSelectedTargetSet(selectedTarget);
        return {
            solutionName: this.solutionName,
            solutionPath: this.solutionPath,
            targets: targets,
            selectedTarget: selectedTarget,
            projects: projects,
            images: selectedTargetSet?.images,
            availableCoreNames: this.availableCoreNames,
            usedCoreNames: this.usedCoreNames,
        };
    }

    /**
     * Set data from SolutionData object to CSolutionYmlFile
     */
    public set solutionData(selectedContextState: SolutionData) {
        this.applySelection(selectedContextState, true);
    }

    /** Table messages edit project/image selection; debugger state is restored only by host undo/redo snapshots. */
    public applyDialogSelection(selectedContextState: SolutionData): void {
        this.applySelection(selectedContextState, false);
    }

    private applySelection(selectedContextState: SolutionData, restoreDebugger: boolean): void {

        this.setActiveTargetSet(selectedContextState.selectedTarget?.name ?? '', selectedContextState.selectedTarget?.selectedSet);
        const activeTargetSetWrap = this.activeTargetSetWrap;
        this.updateSelectedProjects(activeTargetSetWrap, selectedContextState.projects);
        this.updateSelectedImages(activeTargetSetWrap, selectedContextState.images ?? []);
        if (restoreDebugger) this.updateDebuggerFromSnapshot(selectedContextState);
        this.activeTargetSetWrap.purgeImages();
    }



    /**
     * Ensures active target type in cmsis.json exists in current solution targets.
     * @returns True if active target type was corrected and saved.
     */
    public async ensureActiveTargetTypeName(): Promise<boolean> {
        const targets: TargetType[] = [];
        for (const tt of this.csolutionYml.targetTypes) {
            const ttm = this.targetTypeWrapToModel(tt);
            targets.push(ttm);
        }
        return this.ensureActiveTargetTypeNameInKnownTargets(targets.map(t => t.name));
    }

    private collectTargets() {
        const targets: TargetType[] = [];
        let selectedTarget: TargetType | undefined = undefined;
        for (const tt of this.csolutionYml.targetTypes) {
            const ttm = this.targetTypeWrapToModel(tt);
            targets.push(ttm);
        }

        const selectedTargetName = this.activeTargetTypeName;
        if (selectedTargetName) {
            selectedTarget = targets.find(target => target.name === selectedTargetName);
        }

        if (!selectedTarget) {
            selectedTarget = targets[0];
        }
        return { targets, selectedTarget };
    }

    private targetTypeWrapToModel(tt: TargetTypeWrap): TargetType {
        return {
            name: tt.name,
            board: tt.board,
            device: tt.device,
            compiler: tt.getValue('compiler'),
            targetSets: this.collectTargetSets(tt),
            selectedSet: this.getSelectedSetWrap(tt)?.name,
        };
    }

    private collectProjects() {
        const projects: ProjectSelection[] = [];
        for (const pr of this.csolutionYml.projectRefs) {
            const projectContext = this.activeTargetSetWrap?.findProjectContext(pr.projectName);
            const prj = this.projectRefWrapToProjectSelection(pr, projectContext);
            projects.push(prj);
        }
        return projects;
    }

    private projectRefWrapToProjectSelection(pr: ProjectRefWrap, projectContext?: ImageWrap): ProjectSelection {
        const buildTypes = this.csolutionYml.buildTypeNames;
        let buildType = extractSuffix(projectContext?.projectContext, '.');
        if (!buildType && buildTypes.length > 0) {
            buildType = buildTypes[0];
        }
        const projectName = pr.projectName;
        const cproject = this.csolutionYml.getProject(projectName);
        return {
            name: pr.projectName,
            path: pr.projectPath,
            selected: !!projectContext,
            load: projectContext?.load,
            selectedBuildType: buildType,
            buildTypes: buildTypes,
            device: cproject?.deviceProcessor || pr.deviceProcessor,
            projectType: cproject?.projectType || pr.projectType,
            ...(cproject?.readOnly || pr.projectType ? { readOnly: true } : {}),
        };
    }


    private collectTargetSets(tt: TargetTypeWrap): TargetSet[] {
        const targetSets: TargetSet[] = [];
        for (const ts of tt.targetSets) {
            targetSets.push(this.targetSetWrapToModel(ts));
        }
        return targetSets;
    }

    private targetSetWrapToModel(ts: TargetSetWrap): TargetSet {
        const debuggerWrap = this.adjustDebuggerName(ts.debugger); // alias to name;
        return {
            name: ts.name,
            images: this.imagesFromTargetSetWrap(ts),
            debugger: debuggerWrap?.object as GenericPropertyList,
        };
    }
    private imagesFromTargetSetWrap(ts?: TargetSetWrap): ImageSelection[] {
        const images: ImageSelection[] = [];
        if (ts) {
            for (const image of ts.imagesOnly) {
                images.push(this.imageWrapToImageSelection(image));
            }
        }
        return images;
    }

    private imageWrapToImageSelection(image: ImageWrap): ImageSelection {
        return {
            name: path.basename(image.name),
            path: image.name,
            selected: true,
            loadOffset: image.getValue('loadOffset'),
            load: image.load,
            device: image.device,
        };
    }

    private updateDebuggerFromSnapshot(selectedContextState: SolutionData): void {
        const targetName = selectedContextState.selectedTarget?.name;
        const targetModel = selectedContextState.targets.find(t => t.name === targetName);
        const selectedSetName = targetModel?.selectedSet ?? selectedContextState.selectedTarget?.selectedSet;
        const targetSetModel = targetModel?.targetSets?.find(ts => ts.name === selectedSetName);
        const debuggerData = targetSetModel?.debugger;

        const targetSetWrap = this.activeTargetSetWrap;
        const existingDebugger = targetSetWrap.debugger;

        if (debuggerData) {
            const dbgWrap = targetSetWrap.ensureDebugger();
            dbgWrap.object = debuggerData;
        } else if (existingDebugger?.item && targetSetWrap.item) {
            targetSetWrap.item.removeChild(existingDebugger.item);
        }
    }

    private updateSelectedProjects(targetSetWrap: TargetSetWrap, projects: ProjectSelection[]) {
        for (const project of projects) {
            let projectContextWrap = targetSetWrap.findProjectContext(project.name);
            if (!project.selected) {
                projectContextWrap?.remove();
            } else {
                const contextName = project.name + (project.selectedBuildType ? ('.' + project.selectedBuildType) : '');
                if (!projectContextWrap) {
                    projectContextWrap = targetSetWrap.addProjectContext(contextName);
                }
                projectContextWrap.name = contextName; // updates context name, e.g. MyProject.Debug -> MyProject.Release
                projectContextWrap.load = project.load;
            }
        }
    }

    private updateSelectedImages(targetSetWrap: TargetSetWrap, images: ImageSelection[]) {
        const paths = images.map(img => img.path);
        // remove unselected images
        for (const imageWrap of targetSetWrap.imagesOnly) {
            if (!paths.includes(imageWrap.name)) {
                imageWrap.remove();
            }
        }
        // add new ones
        for (const image of images) {
            const imageWrap = targetSetWrap.ensureImage(image.path);
            imageWrap.load = image.load;
            imageWrap.device =
                (image.device && this.availableCoreNamesCache.includes(image.device))
                    ? image.device
                    : undefined;
        }
    }

    /** Applies user-provided default overrides to options throughout the adapter's section tree. */
    private customizeDebugAdapterDefaults(da: Optional<DebugAdapter>) {
        if (da && da.name in this.customDebugAdapterDefaults && da['user-interface']) {
            const customConfig = this.customDebugAdapterDefaults[da.name];
            /** Applies dotted YAML keys recursively, including sections identified by their child IDs. */
            const applyDefaults = (sections: UISection[], parents: UISection[] = []): void => {
                sections.forEach(section => {
                    const branch = [...parents, section];
                    section.options.forEach(option => {
                        const yamlKey = [...sectionYamlPath(branch), option['yml-node']].join('.');
                        if (yamlKey in customConfig) {
                            option.default = customConfig[yamlKey];
                        }
                    });
                    applyDefaults(section.subsections ?? [], branch);
                });
            };
            applyDefaults(da['user-interface']);
        }
        return da;
    }

    /**
     * Sets selected debugger and initializes top-level defaults, preserving the start processor.
     * @param name Debugger adapter name or alias.
     */
    public setSelectedDebugger(name: string) {
        const startPname = this.activeDebugger?.startPname;
        const adapter = this.debugAdaptersYmlFile?.getAdapterByName(name);
        this.customizeDebugAdapterDefaults(adapter);

        // ultimately convert alias to real name
        const adapterName = adapter?.name ?? name;

        const selectedDebugger: Record<string, string | number> = { name: adapterName };

        const uiSection = adapter?.['user-interface']?.find(sec => sectionYamlNodeName(sec) === undefined);
        uiSection?.options?.forEach(option => {
            const value = storedOptionDefault(option);
            if (value !== undefined) {
                selectedDebugger[option['yml-node']] = value;
            }
        });

        const debuggerWrap = this.activeTargetSetWrap.ensureDebugger(adapterName);
        debuggerWrap.object = selectedDebugger;
        if (startPname !== undefined) {
            debuggerWrap.startPname = startPname;
        }
    }
};
