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

import * as React from 'react';
import { Dropdown } from '../../../common/components/dropdown';
import { SearchableTreeView } from '../../../common/components/searchable-tree-view';
import { TreeViewCategory, TreeViewItem } from '../../../common/components/tree-view';
import { BoardHardwareOption, DeviceHardwareOption, labelForHardwareOption, recentHardwareKeys } from '../../cmsis-solution-types';
import { HardwareKeys } from '../../create-solution-dto';
import { HardwareSelection } from '../state/hardware-selection';
import { CreateSolutionAction, CreateSolutionState, emptyHardwareLists } from '../state/reducer';
import { ValidationErrors } from '../state/validation';
import './create-solution.css';
import { HardwarePanel } from './hardware-panel';
import './hardware-row.css';
import { validationError } from './validation-message';

export type HardwareRowProps = {
    state: CreateSolutionState;
    disabled: boolean;
    dispatch: React.Dispatch<CreateSolutionAction>;
    validationErrors: Pick<ValidationErrors, 'deviceSelection' | 'targetType'>;
    webServicesEnabled: boolean;
    targetTypeFieldEnabled: boolean;
    onOpen?: () => void;
    onClose?: () => void;
}

type HardwareKind = 'Board' | 'Device';
type HardwareOption = BoardHardwareOption | DeviceHardwareOption;

function catalogEntries<T extends HardwareOption>(categories: TreeViewCategory<T>[]): T[] {
    return categories.flatMap(category => [
        ...category.items.map(item => item.value),
        ...catalogEntries(category.categories),
    ]);
}

function asHardwareSelection(option: HardwareOption | undefined): HardwareSelection | undefined {
    if (option) {
        return 'mountedDevices' in option ? { type: 'Boards', value: option } : { type: 'Devices', value: option };
    }
    return undefined;
}

export const HardwareRow = (props: HardwareRowProps) => {
    const { state, disabled, webServicesEnabled, targetTypeFieldEnabled, dispatch, validationErrors } = props;
    const { boards, devices } = state.hardwareLists.type === 'loaded' ? state.hardwareLists.result : emptyHardwareLists;
    const board = state.boardSelection.value;
    const device = state.deviceSelection.value;
    const mountedDeviceKeys = React.useMemo(() => board && new Set(board.mountedDevices.map(({ key }) => key)), [board]);
    const boardCatalog = React.useMemo(() => catalogEntries(boards), [boards]);
    const deviceCatalog = React.useMemo(() => catalogEntries(devices), [devices]);
    const [picker, setPicker] = React.useState<HardwareKind>();
    const targetBoardHelp = 'Select a development board, or virtual platform';
    const targetDeviceHelp = 'Select an MCU device, or virtual platform';

    const closePicker = (kind: HardwareKind) => {
        if (picker === kind) {
            setPicker(undefined);
            props.onClose?.();
        }
    };

    const openPicker = (kind: HardwareKind, empty = false) => {
        setPicker(kind);
        props.onOpen?.();
        if (kind === 'Board') {
            const boardPreview = empty ? undefined : board;
            dispatch({ type: 'SET_BOARD_TREE_VIEW_SEARCH', search: boardPreview ? labelForHardwareOption(boardPreview) : '' });
            dispatch({ type: 'SET_BOARD_PREVIEW', boardPreview });
        } else {
            const devicePreview = empty ? undefined : device;
            dispatch({ type: 'SET_DEVICE_TREE_VIEW_SEARCH', search: devicePreview ? labelForHardwareOption(devicePreview) : '' });
            dispatch({ type: 'SET_DEVICE_PREVIEW', devicePreview });
        }
    };

    const loading = state.hardwareLists.type === 'idle' || state.hardwareLists.type === 'loading';
    const loadingText = webServicesEnabled ? 'Loading using Web Service…' : 'Loading…';

    const noEntriesMessage = (kind: HardwareKind) => {
        if (loading) {
            return <div>{loadingText}</div>;
        }
        if (state.hardwareLists.type === 'loaded') {
            if (webServicesEnabled || (kind === 'Device' && board)) {
                return <div>{`No ${kind}s found.`}</div>;
            }
            return <div>{kind} not found? Enable <a href="vscode://settings/cmsis-csolution.useWebServices">Use Web Services</a> in CMSIS Solution settings.</div>;
        }
        return undefined;
    };

    const onSelectRecent = (selection: HardwareKeys) => dispatch({ type: 'SELECT_RECENT_HARDWARE', selection });
    const pickerProps = { disabled, dispatch, loadingText: loading ? loadingText : undefined, openPicker, closePicker };

    return (
        <div id="create-solution-hardware" className="form-row">
            <div className="hardware-config-row">
                <div className="form-row" title={targetBoardHelp}>
                    <HardwarePicker
                        {...pickerProps}
                        kind="Board"
                        label="Target Board (Optional)"
                        selection={board}
                        recentKeys={recentHardwareKeys(state.hardwareHistory, 'boardKey')}
                        catalog={boardCatalog}
                        tree={boards}
                        preview={state.boardPreview}
                        hardwareInfo={state.hardwareInfo?.boardInfo?.key === state.boardPreview?.key ? state.hardwareInfo : undefined}
                        search={state.boardTreeViewSearch}
                        noEntriesMessage={noEntriesMessage('Board')}
                        expanded={picker === 'Board'}
                        onSelectRecent={boardKey => onSelectRecent({ boardKey })}
                        onClear={() => dispatch({ type: 'CLEAR_BOARD_SELECTION' })}
                        onSearch={search => dispatch({ type: 'SET_BOARD_TREE_VIEW_SEARCH', search })}
                        onPreview={boardPreview => dispatch({ type: 'SET_BOARD_PREVIEW', boardPreview })}
                    />
                </div>
                <div className="form-row" title={targetDeviceHelp}>
                    <HardwarePicker
                        {...pickerProps}
                        kind="Device"
                        label="Target Device"
                        selection={device}
                        recentKeys={recentHardwareKeys(state.hardwareHistory, 'deviceKey').filter(key => mountedDeviceKeys?.has(key) ?? true)}
                        catalog={deviceCatalog}
                        tree={devices}
                        itemPredicate={mountedDeviceKeys && (item => mountedDeviceKeys.has(item.value.key))}
                        preview={state.devicePreview}
                        hardwareInfo={state.hardwareInfo?.deviceInfo?.key === state.devicePreview?.key ? state.hardwareInfo : undefined}
                        search={state.deviceTreeViewSearch}
                        noEntriesMessage={noEntriesMessage('Device')}
                        expanded={picker === 'Device'}
                        onSelectRecent={deviceKey => onSelectRecent({ deviceKey })}
                        onClear={() => dispatch({ type: 'CLEAR_DEVICE_SELECTION' })}
                        onSearch={search => dispatch({ type: 'SET_DEVICE_TREE_VIEW_SEARCH', search })}
                        onPreview={devicePreview => dispatch({ type: 'SET_DEVICE_PREVIEW', devicePreview })}
                    />
                    {validationError(validationErrors.deviceSelection)}
                </div>
                {targetTypeFieldEnabled && <div className="form-row">
                    <label htmlFor="create-solution-target-type">Target Type</label>
                    <input
                        id="create-solution-target-type"
                        onChange={e => dispatch({ type: 'SET_TARGET_TYPE', targetType: e.target.value })}
                        value={state.targetType.value}
                        disabled={disabled}
                        placeholder="Enter target type"
                        title="A descriptive name for your target" />
                    {validationError(validationErrors.targetType)}
                </div>}
            </div>
        </div>
    );
};

type HardwarePickerProps<T extends HardwareOption> = {
    kind: HardwareKind;
    label: string;
    selection: T | undefined;
    recentKeys: string[];
    catalog: T[];
    tree: TreeViewCategory<T>[];
    itemPredicate?: (item: TreeViewItem<T>) => boolean;
    preview: T | undefined;
    hardwareInfo: CreateSolutionState['hardwareInfo'];
    search: string;
    noEntriesMessage: React.ReactNode;
    disabled: boolean;
    loadingText?: string;
    dispatch: React.Dispatch<CreateSolutionAction>;
    expanded: boolean;
    openPicker: (kind: HardwareKind, empty?: boolean) => void;
    closePicker: (kind: HardwareKind) => void;
    onSelectRecent: (key: string) => void;
    onClear: () => void;
    onSearch: (search: string) => void;
    onPreview: (option: T) => void;
}

const HardwarePicker = <T extends HardwareOption>(props: HardwarePickerProps<T>) => {
    const { kind, label, selection, recentKeys, catalog, disabled, expanded } = props;
    const target = kind.toLowerCase();
    const browseLabel = `Browse for ${kind}`;
    const comboId = `create-solution-${target}-target`;
    const browserId = `create-solution-${target}-browser`;
    const controls = React.useRef<HTMLDivElement>(null);
    const browseButton = React.useRef<HTMLButtonElement>(null);
    const catalogByKey = React.useMemo(() => new Map(catalog.map(option => [option.key, option])), [catalog]);
    const options = recentKeys.map(key => catalogByKey.get(key)).filter(option => option !== undefined);
    const selectLabel = `Select ${kind}`;
    const historyLabel = `${kind} history`;

    const close = () => props.closePicker(kind);
    return (
        <>
            <label htmlFor={comboId}>{label}</label>
            <div className="hardware-combo" ref={controls}>
                <button
                    id={comboId}
                    type="button"
                    className="hardware-browse-button"
                    ref={browseButton}
                    title={browseLabel}
                    aria-describedby={`${comboId}-value`}
                    aria-expanded={expanded}
                    aria-controls={expanded ? browserId : undefined}
                    disabled={disabled}
                    onClick={() => expanded ? close() : props.openPicker(kind)}
                ><span id={`${comboId}-value`}>{selection ? labelForHardwareOption(selection) : props.loadingText ?? selectLabel}</span></button>
                {selection && <button
                    type="button"
                    className="hardware-clear-button codicon codicon-close"
                    title={`Clear ${kind}`}
                    aria-label={`Clear ${kind}`}
                    disabled={disabled}
                    onClick={() => {
                        close();
                        props.onClear();
                        browseButton.current?.focus();
                    }}
                />}
                {options.length > 0 && <div className="hardware-history">
                    <span className="codicon codicon-chevron-down" aria-hidden="true" />
                    <select aria-label={historyLabel} title={historyLabel} disabled={disabled} value="" onFocus={close} onChange={event => {
                        if (event.target.value === 'browse') {
                            props.openPicker(kind, true);
                        } else {
                            props.onSelectRecent(event.target.value);
                            browseButton.current?.focus();
                        }
                    }}>
                        <option hidden value="" />
                        <option value="browse">{selectLabel}</option>
                        {options.map(option => <option key={option.key} value={option.key}>{labelForHardwareOption(option)}</option>)}
                    </select>
                </div>}
            </div>
            <Dropdown
                expanded={expanded}
                dropdownClass="hardware-picker-dropdown"
                triggerRef={controls}
                onClose={close}
                content={
                    <div id={browserId} className="searchtree-container" onKeyDown={event => {
                        if (event.key === 'Escape') {
                            close();
                            browseButton.current?.focus();
                        }
                    }}>
                        <div className="searchtreeview">
                            <SearchableTreeView<T>
                                autoFocus
                                searchValue={props.search}
                                onChange={props.onSearch}
                                topLevelCategories={props.tree}
                                itemPredicate={props.itemPredicate}
                                onSelect={item => props.onPreview(item.value)}
                                noEntriesMessage={props.noEntriesMessage}
                            />
                        </div>
                        <div className="hardware-panel">
                            <HardwarePanel
                                hardwareSelection={asHardwareSelection(selection)}
                                hardwareInfo={props.hardwareInfo}
                                previewHardware={asHardwareSelection(props.preview)}
                                dispatch={props.dispatch}
                                onClick={() => {
                                    close();
                                    browseButton.current?.focus();
                                }}
                            />
                        </div>
                    </div>
                }
            />
        </>
    );
};
