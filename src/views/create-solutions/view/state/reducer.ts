/**
 * Copyright 2023-2026 Arm Limited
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

import { AsyncStatus } from '../../../async-status';
import { TreeViewCategory } from '../../../common/components/tree-view';
import { BoardHardwareOption, DeviceHardwareOption, HardwareInfo, NewProject, Trustzone } from '../../cmsis-solution-types';
import { DraftProjectDetails, DraftProjectSelection, HardwareHistory, HardwareKeys, HardwareLists } from '../../create-solution-dto';
import * as Messages from '../../messages';
import { FieldAndInteraction, hadInteraction } from './field-and-interaction';
import { createProjectsForTemplateAndHardware, CSolutionTemplate, hardwareTemplateOptions } from './templates';

export type CompilerDisplay = 'Arm Compiler 6' | 'GCC' | 'LLVM' | '';
export type CreateProgress = 'idle' | 'checking' | 'creating';

export type Template = {
    type: 'template';
    value: CSolutionTemplate;
}

export type DataManagerExample = {
    type: 'dataManagerApp';
    value: DraftProjectDetails;
}

export type DraftProject = DraftProjectSelection;

export const emptyHardwareLists = { boards: [], devices: [] };

export type CreateSolutionState = {
    createProgress: CreateProgress;
    compiler: CompilerDisplay;
    initGit: boolean;
    showOpenDialog: boolean;
    boardTreeViewSearch: string;
    deviceTreeViewSearch: string;
    examplesTreeViewSearch: string;
    hardwareLists: AsyncStatus<HardwareLists>;
    hardwareHistory: HardwareHistory;
    hardwareInfo: HardwareInfo | undefined;
    projects: FieldAndInteraction<NewProject>[];
    datamanagerApps: Array<TreeViewCategory<string>>;
    selectedTemplate: FieldAndInteraction<DraftProject | undefined>;
    boardSelection: FieldAndInteraction<BoardHardwareOption | undefined>;
    deviceSelection: FieldAndInteraction<DeviceHardwareOption | undefined>;
    boardPreview: BoardHardwareOption | undefined;
    devicePreview: DeviceHardwareOption | undefined;
    solutionLocation: FieldAndInteraction<string>;
    solutionName: FieldAndInteraction<string>;
    solutionFolder: FieldAndInteraction<string>;
    solutionExists: AsyncStatus<Messages.SolutionDirectoryConflict | null>;
    targetType: FieldAndInteraction<string>;
    platform: Messages.Platform;
    webServicesEnabled: boolean;
    selectedDraftProjectId: string;
    fromAllPackVersions: boolean;
    showWebAndUvExamples: FieldAndInteraction<boolean>;
    servicesErrors: string[];
}

export const initialState: CreateSolutionState = {
    createProgress: 'idle',
    compiler: '',
    hardwareLists: { type: 'loading' },
    hardwareHistory: [],
    initGit: true,
    showOpenDialog: false,
    boardTreeViewSearch: '',
    deviceTreeViewSearch: '',
    examplesTreeViewSearch: '',
    solutionName: { value: '', hadInteraction: false },
    solutionFolder: { value: '', hadInteraction: false },
    projects: [],
    datamanagerApps: [],
    selectedTemplate: { value: undefined, hadInteraction: false },
    solutionLocation: { value: '', hadInteraction: false },
    boardSelection: { value: undefined, hadInteraction: false },
    deviceSelection: { value: undefined, hadInteraction: false },
    boardPreview: undefined,
    devicePreview: undefined,
    solutionExists: { type: 'loaded', result: null },
    hardwareInfo: undefined,
    targetType: { value: '', hadInteraction: false },
    platform: 'ksc',
    webServicesEnabled: false,
    selectedDraftProjectId: '',
    fromAllPackVersions: false,
    showWebAndUvExamples: { value: false, hadInteraction: false },
    servicesErrors: [],
};

export type CreateSolutionAction
    = { type: 'TOGGLE_INIT_GIT' }
    | { type: 'CREATION_CHECK_START' }
    | { type: 'CREATION_START' }
    | { type: 'CREATION_END' }
    | { type: 'SET_COMPILER', compiler: CompilerDisplay }
    | { type: 'SET_SELECTED_TEMPLATE', template: DraftProject }
    | { type: 'SET_SOLUTION_NAME', solutionName: string }
    | { type: 'SET_SOLUTION_FOLDER', solutionFolder: string }
    | { type: 'MODIFY_PROJECT', request: ProjectRequest }
    | { type: 'SET_SOLUTION_LOCATION', solutionLocation: string }
    | { type: 'SET_BOARD_SELECTION', boardSelection: BoardHardwareOption }
    | { type: 'CLEAR_BOARD_SELECTION' }
    | { type: 'SET_DEVICE_SELECTION', deviceSelection: DeviceHardwareOption }
    | { type: 'CLEAR_DEVICE_SELECTION' }
    | { type: 'SELECT_RECENT_HARDWARE', selection: HardwareKeys }
    | { type: 'SET_BOARD_PREVIEW', boardPreview: BoardHardwareOption | undefined }
    | { type: 'SET_DEVICE_PREVIEW', devicePreview: DeviceHardwareOption | undefined }
    | { type: 'INCOMING_MESSAGE', message: Messages.IncomingMessage }
    | { type: 'START_SOLUTION_EXISTS_CHECK' }
    | { type: 'END_SOLUTION_EXISTS_CHECK', result: Messages.SolutionDirectoryConflict | null }
    | { type: 'SET_BOARD_TREE_VIEW_SEARCH', search: string }
    | { type: 'SET_DEVICE_TREE_VIEW_SEARCH', search: string }
    | { type: 'SET_EXAMPLES_TREE_VIEW_SEARCH', search: string }
    | { type: 'SET_TARGET_TYPE', targetType: string }
    | { type: 'SET_PLATFORM', name: Messages.Platform }
    | { type: 'TOGGLE_OPEN_MODAL' }
    | { type: 'SET_SELECTED_DRAFTPROJECT_ID', id: string }
    | { type: 'TOGGLE_ALL_PACK_VERSIONS' }
    | { type: 'TOGGLE_WEB_AND_UV_EXAMPLES' }
    ;

export const visibleDraftProjects = (state: Pick<CreateSolutionState, 'datamanagerApps' | 'showWebAndUvExamples'>): Array<TreeViewCategory<string>> => {
    if (state.showWebAndUvExamples.value) {
        return state.datamanagerApps;
    }
    return state.datamanagerApps.filter(category => category.header !== 'Web').flatMap(category => {
        const categories = category.header === 'Local'
            ? category.categories.filter(child => child.header !== 'uVision Examples' && (child.items.length || child.categories.length))
            : category.categories;
        return category.items.length || categories.length ? [{ ...category, categories }] : [];
    });
};

const clearHiddenDraftProject = (state: CreateSolutionState): CreateSolutionState => {
    const containsSelection = (categories: Array<TreeViewCategory<string>>): boolean => categories.some(category =>
        category.items.some(item => item.value === state.selectedDraftProjectId) || containsSelection(category.categories));
    if (!state.selectedDraftProjectId || containsSelection(visibleDraftProjects(state))) {
        return state;
    }
    return {
        ...state,
        selectedDraftProjectId: '',
        selectedTemplate: { value: undefined, hadInteraction: false },
        projects: [],
    };
};

export const incomingMessageReducer = (state: CreateSolutionState, message: Messages.IncomingMessage): CreateSolutionState => {
    switch (message.type) {
        case 'TARGET_DATA':
            return {
                ...state,
                hardwareLists: { type: 'loaded', result: { boards: message.data.boards, devices: message.data.devices } },
                servicesErrors: message.errors,
            };
        case 'HARDWARE_HISTORY':
            return { ...state, hardwareHistory: message.history };
        case 'HARDWARE_INFO':
            return {
                ...state,
                hardwareInfo: message.data,
            };
        case 'SOLUTION_LOCATION':
            return {
                ...state,
                solutionLocation: { value: message.data.path, hadInteraction: true },
            };
        case 'REQUEST_SUCCESSFUL':
        case 'REQUEST_FAILED':
        case 'RECENT_HARDWARE':
            return state;
        case 'HARDWARE_DEFAULTS': {
            const { board, device } = message.data;
            if (board) {
                const selected = selectBoard(state, board, device?.key);
                return state.boardSelection.value?.key === board.key
                    && state.deviceSelection.value?.key === selected.deviceSelection.value?.key ? state : selected;
            }
            if (device && state.boardSelection.value) {
                return selectDevice(selectBoard(state, undefined), device);
            }
            return device && device.key !== state.deviceSelection.value?.key ? selectDevice(state, device) : state;
        }
        case 'PLATFORM':
            return {
                ...state,
                platform: message.data.name
            };
        case 'DATAMANAGER_APPS_DATA': {
            const hasLocalExamples = message.data.some(category => category.header === 'Local' && category.categories.some(child =>
                (child.header === 'Csolution Examples' || child.header === 'Reference Applications') && child.items.length > 0));
            return clearHiddenDraftProject({
                ...state,
                datamanagerApps: message.data,
                showWebAndUvExamples: state.showWebAndUvExamples.hadInteraction
                    ? state.showWebAndUvExamples
                    : { value: !hasLocalExamples, hadInteraction: false },
            });
        }
        case 'STATE_USE_WEBSERVICES':
            return {
                ...state,
                webServicesEnabled: message.enabled,
            };
        case 'DRAFTPROJECT_INFO': {
            const validSolutionName = convertToValidSolutionName(message.data.name);

            return applyTemplateIfValid({
                ...state,
                selectedTemplate: hadInteraction({ type: 'dataManagerApp', value: message.data }),
                solutionName: { hadInteraction: false, value: validSolutionName },
                solutionFolder: { hadInteraction: false, value: validSolutionName },
            });
        }
        default:
            return state;
    }
};

export type ProjectRequest
    = { type: 'ADD_PROJECT' }
    | { type: 'REMOVE_PROJECT', index: number }
    | { type: 'UPDATE_PROJECT_NAME', index: number, name: string }
    | { type: 'UPDATE_PROJECT_CORE', index: number, processorName: string }
    | { type: 'UPDATE_PROJECT_TRUSTZONE', index: number, trustzone: Trustzone }

const updateProjectProperty = <T extends keyof NewProject>(projects: FieldAndInteraction<NewProject>[], requestIndex: number, key: T, propValue: NewProject[T]): FieldAndInteraction<NewProject>[] => {
    return projects.map(({ value }, index)  => index === requestIndex ?
        { value: { ...value, [key]: propValue }, hadInteraction: true } : { value, hadInteraction: true });
};

const updateProjectCore  = (projects: FieldAndInteraction<NewProject>[], deviceSelection: DeviceHardwareOption, requestIndex: number, requestedProcessorName: string): FieldAndInteraction<NewProject>[] => {
    const newCoreHasTrustZone = deviceSelection.processors.find(({ name }) => name === requestedProcessorName)?.supportsTrustZone;
    const projectsWithUpdatedDeviceAndCore = updateProjectProperty(projects, requestIndex, 'processorName', requestedProcessorName);
    return !newCoreHasTrustZone ? updateProjectProperty(projectsWithUpdatedDeviceAndCore, requestIndex, 'trustzone', 'off') : projectsWithUpdatedDeviceAndCore;
};

export const modifyProjectReducer = (state: CreateSolutionState, request: ProjectRequest): CreateSolutionState => {
    switch (request.type) {
        case 'REMOVE_PROJECT':
            return { ...state, projects: state.projects.filter((_, index) => index !== request.index) };
        case 'ADD_PROJECT': {
            if (state.deviceSelection) {
                const device = state.deviceSelection.value;
                const processorName = device?.processors[0]?.name || '';

                return { ...state, projects: [
                    ...state.projects,
                    { value: { name: '', trustzone: 'off', processorName }, hadInteraction: false }
                ] };
            }

            return state;
        }
        case 'UPDATE_PROJECT_NAME':
            return { ...state, projects: updateProjectProperty(state.projects, request.index, 'name', request.name) };
        case 'UPDATE_PROJECT_CORE':
            return { ...state, projects: state.deviceSelection.value ? updateProjectCore(state.projects, state.deviceSelection.value, request.index, request.processorName) : state.projects };
        case 'UPDATE_PROJECT_TRUSTZONE':
            return { ...state, projects: updateProjectProperty(state.projects, request.index, 'trustzone', request.trustzone) };
        default:
            return request;
    }
};

const applyTemplateIfValid = (state: CreateSolutionState): CreateSolutionState => {
    const deviceSelection = state.deviceSelection.value;
    const templateName = state.selectedTemplate.value?.type === 'template' ? state.selectedTemplate.value.value : undefined;

    if (deviceSelection && templateName) {
        const projects = createProjectsForTemplateAndHardware(deviceSelection, templateName);
        return { ...state, projects };
    } else if (state.selectedTemplate.value?.type === 'dataManagerApp') {
        return { ...state, projects: [], selectedTemplate: state.selectedTemplate };
    }

    return state;
};

export const alignTemplate = (currentTemplate: DraftProject | undefined, deviceSelection: DeviceHardwareOption): FieldAndInteraction<Template | undefined> => {
    if (!currentTemplate) {
        return { value: currentTemplate, hadInteraction: false };
    }
    const validTemplates = hardwareTemplateOptions(deviceSelection);
    let newTemplate: Template;
    if (currentTemplate.type !== 'template') {
        newTemplate = { type: 'template', value: validTemplates[0] };
    } else {
        newTemplate = validTemplates.some(template => template.name === currentTemplate.value.name) ? currentTemplate : { type: 'template', value: validTemplates[0] };
    }
    return { value: newTemplate, hadInteraction: true };
};

const clearDevice = (state: CreateSolutionState): CreateSolutionState => ({
    ...state,
    deviceSelection: { hadInteraction: false, value: undefined },
    devicePreview: undefined,
    targetType: { hadInteraction: false, value: '' },
    selectedTemplate: { hadInteraction: false, value: undefined },
    selectedDraftProjectId: '',
    projects: [],
    datamanagerApps: [],
    solutionFolder: { hadInteraction: false, value: '' },
    showWebAndUvExamples: { value: false, hadInteraction: false },
});

const selectBoard = (state: CreateSolutionState, boardSelection: BoardHardwareOption | undefined, configuredDeviceKey?: string): CreateSolutionState => {
    const pairedDeviceKey = boardSelection && state.hardwareHistory.find(hardware => hardware.boardKey === boardSelection.key)?.deviceKey;
    const preferredDeviceKey = configuredDeviceKey
        ?? (state.boardSelection.value?.key === boardSelection?.key ? state.deviceSelection.value?.key : undefined)
        ?? pairedDeviceKey;
    const mountedDevice = boardSelection?.mountedDevices.find(device => device.key === preferredDeviceKey)
        ?? boardSelection?.mountedDevices[0];
    const newState = clearDevice({ ...state, boardSelection: hadInteraction(boardSelection), boardPreview: boardSelection });
    const selectedState = mountedDevice ? selectDevice(newState, mountedDevice) : newState;
    const hardwareChanged = state.boardSelection.value?.key !== selectedState.boardSelection.value?.key
        || state.deviceSelection.value?.key !== selectedState.deviceSelection.value?.key;
    return {
        ...selectedState,
        showWebAndUvExamples: hardwareChanged ? { value: false, hadInteraction: false } : state.showWebAndUvExamples,
    };
};

const convertToTargetTypeName = (name: string): string => {
    return name
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .substring(0, 32);
};

const selectDevice = (state: CreateSolutionState, deviceSelection: DeviceHardwareOption): CreateSolutionState => {
    const hardwareChanged = state.deviceSelection.value?.key !== deviceSelection.key;
    return applyTemplateIfValid({
        ...state,
        ...(hardwareChanged ? {
            datamanagerApps: [],
            selectedDraftProjectId: '',
            showWebAndUvExamples: { value: false, hadInteraction: false },
        } : {}),
        deviceSelection: hadInteraction(deviceSelection),
        selectedTemplate: alignTemplate(state.selectedTemplate.value, deviceSelection),
        devicePreview: deviceSelection,
        targetType: { hadInteraction: false, value: convertToTargetTypeName(deviceSelection.id.name) }
    });
};

export const convertToValidSolutionName = (solutionName: string) => {

    return solutionName
        .replace(/[^\w\s]/g, '-')
        .replace(/\s{2,}/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+/g, '')
        .replace(/-+$/g, '')
        .replace(/\s/g, '_');
};

export const createSolutionReducer = (state: CreateSolutionState, action: CreateSolutionAction): CreateSolutionState => {
    switch (action.type) {
        case 'TOGGLE_INIT_GIT':
            return { ...state, initGit: !state.initGit };
        case 'SET_BOARD_TREE_VIEW_SEARCH':
            return { ...state, boardTreeViewSearch: action.search };
        case 'SET_DEVICE_TREE_VIEW_SEARCH':
            return { ...state, deviceTreeViewSearch: action.search };
        case 'SET_EXAMPLES_TREE_VIEW_SEARCH':
            return { ...state, examplesTreeViewSearch: action.search };
        case 'SET_COMPILER':
            return { ...state, compiler: action.compiler };
        case 'CREATION_CHECK_START':
            return {
                ...state,
                createProgress: 'checking',
                solutionName: hadInteraction(state.solutionName.value),
                projects: state.projects.map((project) => ({ value: project.value, hadInteraction: true })),
                solutionLocation: hadInteraction(state.solutionLocation.value),
                solutionFolder: hadInteraction(state.solutionFolder.value),
                boardSelection: hadInteraction(state.boardSelection.value),
                deviceSelection: hadInteraction(state.deviceSelection.value),
                selectedTemplate: hadInteraction(state.selectedTemplate.value),
                targetType: hadInteraction(state.targetType.value),
                platform: state.platform
            };
        case 'CREATION_START':
            return { ...state, createProgress: 'creating' };
        case 'CREATION_END':
            return { ...state, createProgress: 'idle' };
        case 'SET_SELECTED_TEMPLATE': {
            const validSolutionName = convertToValidSolutionName(action.template.value.name);

            return applyTemplateIfValid({
                ...state,
                selectedTemplate: hadInteraction(action.template),
                selectedDraftProjectId: '',
                solutionName: { hadInteraction: false, value: validSolutionName },
                solutionFolder: { hadInteraction: false, value: validSolutionName },
            });
        }
        case 'SET_SELECTED_DRAFTPROJECT_ID': {
            return {
                ...state,
                selectedDraftProjectId: action.id,
            };
        }
        case 'MODIFY_PROJECT':
            return modifyProjectReducer(state, action.request);
        case 'INCOMING_MESSAGE':
            return incomingMessageReducer(state, action.message);
        case 'SET_BOARD_SELECTION':
            return selectBoard(state, action.boardSelection);
        case 'CLEAR_BOARD_SELECTION':
            return selectBoard(state, undefined);
        case 'SET_DEVICE_SELECTION':
            if (state.boardSelection.value && !state.boardSelection.value.mountedDevices.some(device => device.key === action.deviceSelection.key)) {
                return state;
            }
            return selectDevice(state, action.deviceSelection);
        case 'CLEAR_DEVICE_SELECTION':
            return clearDevice(state);
        case 'SELECT_RECENT_HARDWARE':
            return state;
        case 'SET_BOARD_PREVIEW': {
            const hasChanged = state.boardPreview?.key !== action.boardPreview?.key;
            return { ...state, boardPreview: action.boardPreview, hardwareInfo: hasChanged ? undefined : state.hardwareInfo  };
        }
        case 'SET_DEVICE_PREVIEW': {
            const hasChanged = state.devicePreview?.key !== action.devicePreview?.key;
            return { ...state, devicePreview: action.devicePreview, hardwareInfo: hasChanged ? undefined : state.hardwareInfo };
        }
        case 'SET_SOLUTION_LOCATION':
            return { ...state, solutionLocation: hadInteraction(action.solutionLocation) };
        case 'SET_SOLUTION_NAME':
            return { ...state, solutionName: hadInteraction(action.solutionName) };
        case 'SET_SOLUTION_FOLDER':
            return { ...state, solutionFolder: hadInteraction(action.solutionFolder) };
        case 'START_SOLUTION_EXISTS_CHECK':
            return { ...state, solutionExists: { type: 'loading' } };
        case 'END_SOLUTION_EXISTS_CHECK':
            return { ...state, solutionExists: { type: 'loaded', result: action.result } };
        case 'SET_TARGET_TYPE':
            return { ...state, targetType: hadInteraction(action.targetType) };
        case 'SET_PLATFORM':
            return { ...state, platform: action.name };
        case 'TOGGLE_OPEN_MODAL':
            return { ...state, showOpenDialog: !state.showOpenDialog };
        case 'TOGGLE_ALL_PACK_VERSIONS':
            return { ...state, fromAllPackVersions: !state.fromAllPackVersions };
        case 'TOGGLE_WEB_AND_UV_EXAMPLES':
            return clearHiddenDraftProject({
                ...state,
                showWebAndUvExamples: hadInteraction(!state.showWebAndUvExamples.value),
            });
        default:
            // Exhaustiveness check
            return action;
    }
};
