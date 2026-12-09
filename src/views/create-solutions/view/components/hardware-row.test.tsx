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
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { AsyncStatus, asyncLoaded } from '../../../async-status';
import { TreeViewCategory } from '../../../common/components/tree-view';
import { BoardHardwareOption, DeviceHardwareOption } from '../../cmsis-solution-types';
import { boardHardwareOptionFactory, deviceHardwareOptionFactory } from '../../cmsis-solution-types.factories';
import { HardwareLists } from '../../create-solution-dto';
import { hadInteraction } from '../state/field-and-interaction';
import { createSolutionReducer, CreateSolutionState, initialState } from '../state/reducer';
import { ValidationErrors } from '../state/validation';
import { HardwareRow } from './hardware-row';

describe('HardwareRow', () => {
    let container: Element;
    let dispatch: jest.Mock;
    let validationErrors: Pick<ValidationErrors, 'targetType' | 'deviceSelection'>;
    let state: CreateSolutionState;

    const getElements = () => ({
        boardDropdown: container.querySelector('#create-solution-board-target') as HTMLElement,
        deviceDropdown: container.querySelector('#create-solution-device-target') as HTMLElement,
        targetType: container.querySelector('#create-solution-target-type') as HTMLInputElement,
        hardwareRowHeaders: container.querySelector('#create-solution-hardware') as HTMLElement

    });

    const makeTargetCategories = <A,>(param: A) => {
        return {
            header: 'Test Header',
            categories: [],
            items: ['A', 'B', 'C'].map(i => ({
                label: `Item ${i}`,
                value: param,
            }))
        };

    };

    const boards: TreeViewCategory<BoardHardwareOption>[] = ([makeTargetCategories(boardHardwareOptionFactory()), makeTargetCategories(boardHardwareOptionFactory())]);
    const devices: TreeViewCategory<DeviceHardwareOption>[] = ([makeTargetCategories(deviceHardwareOptionFactory())]);
    const hardwareLists: AsyncStatus<HardwareLists> = asyncLoaded({ boards, devices });

    beforeEach(async () => {
        container = document.createElement('div');
        jest.clearAllMocks();
        dispatch = jest.fn();
        state = { ...initialState, hardwareLists };
        validationErrors = { targetType: '', deviceSelection: '' };
    });

    afterEach(() => {
        container.remove();
    });

    it('renders the hardware row validations', async () => {
        validationErrors = { targetType: 'boom', deviceSelection: '' };
        await React.act(async () => createRoot(container).render(
            <HardwareRow
                state={{ ...state, targetType: hadInteraction(''), deviceSelection: hadInteraction(undefined) }}
                disabled={true}
                targetTypeFieldEnabled={true}
                validationErrors={validationErrors}
                webServicesEnabled={state.webServicesEnabled}
                dispatch={dispatch} />
        ));

        const input = container.querySelector('#create-solution-target-type') as HTMLElement;
        expect(input.classList.contains('input-validation-error'));
    });

    it('disables fields when disabled is set to true', async () => {
        await React.act(async () => createRoot(container).render(
            <HardwareRow
                state={state}
                disabled={true}
                targetTypeFieldEnabled={true}
                validationErrors={validationErrors}
                webServicesEnabled={state.webServicesEnabled}
                dispatch={dispatch} />
        ));

        const elements = getElements();

        expect(elements.boardDropdown).toBeDisabled();
        expect(elements.deviceDropdown).toBeDisabled();
        expect(elements.targetType.disabled).toBe(true);
    });

    it('renders the hardware row', async () => {
        await React.act(async () => createRoot(container).render(
            <HardwareRow
                state={state}
                disabled={false}
                targetTypeFieldEnabled={true}
                validationErrors={validationErrors}
                webServicesEnabled={state.webServicesEnabled}
                dispatch={dispatch} />
        ));

        const elements = getElements();

        expect(elements.hardwareRowHeaders!.innerHTML.includes('Target Board')).toBeTruthy();
        expect(elements.hardwareRowHeaders!.innerHTML.includes('Target Device')).toBeTruthy();
        expect(elements.hardwareRowHeaders!.innerHTML.includes('Target Type')).toBeTruthy();
        expect(elements.boardDropdown).toHaveAttribute('title', 'Browse for Board');
        expect(container.querySelector('select')).toBeNull();
    });

    it('clears board selection when clear button is clicked', async () => {
        const boardHardwareOption = boardHardwareOptionFactory();
        await React.act(async () => createRoot(container).render(
            <HardwareRow
                state={{ ...state, targetType: hadInteraction(''), boardSelection: { value: boardHardwareOption, hadInteraction: true } }}
                disabled={false}
                targetTypeFieldEnabled={true}
                validationErrors={validationErrors}
                webServicesEnabled={state.webServicesEnabled}
                dispatch={dispatch} />
        ));
        const clearButton = container.querySelector('[aria-label="Clear Board"]') as HTMLButtonElement;

        React.act(() => {
            Simulate.click(clearButton);
        });

        expect(dispatch).toHaveBeenCalledWith({ type: 'CLEAR_BOARD_SELECTION' });
    });

    it('button is not present when the board has not been selected', async () => {
        await React.act(async () => createRoot(container).render(
            <HardwareRow
                state={{ ...state, targetType: hadInteraction(''), boardSelection: { value: undefined, hadInteraction: false } }}
                disabled={false}
                targetTypeFieldEnabled={true}
                validationErrors={validationErrors}
                webServicesEnabled={state.webServicesEnabled}
                dispatch={dispatch} />
        ));

        const clearButton = container.querySelector('[aria-label="Clear Board"]');
        expect(clearButton).toBeNull();
    });

    it('restricts both device selectors to the board until its clear button is used', () => {
        const first = deviceHardwareOptionFactory({ key: 'ARM::ARMCM33', id: { name: 'ARMCM33', vendor: 'ARM' } });
        const second = deviceHardwareOptionFactory({ key: 'ARM::ARMCM55', id: { name: 'ARMCM55', vendor: 'ARM' } });
        const standalone = deviceHardwareOptionFactory({ key: 'ARM::ARMCM7', id: { name: 'ARMCM7', vendor: 'ARM' } });
        const board = boardHardwareOptionFactory({ mountedDevices: [first, second] });
        const exampleState: CreateSolutionState = {
            ...state,
            boardSelection: hadInteraction(board),
            deviceSelection: hadInteraction(first),
            hardwareHistory: [{ deviceKey: standalone.key }, { boardKey: board.key, deviceKey: second.key }],
            hardwareLists: asyncLoaded({
                boards: [],
                devices: [{
                    header: 'ARM',
                    categories: [],
                    items: [first, second, standalone].map(device => ({ label: device.id.name, value: device })),
                }],
            }),
        };
        function TestHardwareRow() {
            const [state, dispatch] = React.useReducer(createSolutionReducer, exampleState);
            return <HardwareRow state={state} dispatch={dispatch} disabled={false} targetTypeFieldEnabled={false}
                validationErrors={validationErrors} webServicesEnabled={false} />;
        }
        render(<TestHardwareRow />);
        const combo = screen.getByRole('combobox', { name: 'Device history' });
        const browse = screen.getByRole('button', { name: 'Target Device' });
        expect(browse).toHaveTextContent('ARMCM33');
        expect(within(combo).getByRole('option', { name: 'ARMCM55' })).toBeInTheDocument();
        expect(within(combo).queryByRole('option', { name: 'ARMCM7' })).toBeNull();

        fireEvent.click(browse);
        const search = screen.getByPlaceholderText('Search');
        expect(search).toHaveValue('ARMCM33');
        const browser = within(search.closest('.searchtree-container') as HTMLElement);
        fireEvent.change(search, { target: { value: '  ARMCM55  ' } });
        expect(search).toHaveValue('  ARMCM55  ');
        expect(browser.getByText('ARMCM55')).toBeInTheDocument();
        fireEvent.change(search, { target: { value: '' } });
        expect(browser.queryByText('ARMCM7')).toBeNull();
        fireEvent.click(browse);

        expect(within(combo).getAllByRole('option')[0]).toHaveTextContent('Select Device');
        fireEvent.change(combo, { target: { value: 'browse' } });
        // Chromium sends a click to the native select after committing a history entry.
        fireEvent.click(combo);
        const emptySearch = screen.getByPlaceholderText('Search');
        expect(emptySearch).toHaveValue('');
        expect(emptySearch).toHaveFocus();
        expect(screen.getByRole('button', { name: 'Select' })).toBeDisabled();
        fireEvent.keyDown(emptySearch, { key: 'Escape' });
        expect(screen.queryByPlaceholderText('Search')).toBeNull();
        expect(browse).toHaveFocus();
        expect(browse).toHaveTextContent('ARMCM33');

        const clearDevice = screen.getByRole('button', { name: 'Clear Device' });
        fireEvent.click(clearDevice);
        expect(browse).toHaveTextContent('Select Device');
        expect(browse).toHaveFocus();
        expect(screen.getByRole('button', { name: 'Target Board (Optional)' })).toHaveTextContent(board.id.name);
        expect(within(combo).queryByRole('option', { name: 'ARMCM7' })).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Clear Board' }));
        expect(within(combo).getByRole('option', { name: 'ARMCM7' })).toBeInTheDocument();
        fireEvent.click(browse);
        expect(screen.getByPlaceholderText('Search')).toHaveValue('');
        expect(within(document.getElementById('create-solution-device-browser')!).getByText('ARMCM7')).toBeInTheDocument();
    });

    it('offers only catalog history and dispatches a recent board directly', () => {
        const board = boards[0].items[0].value;
        const props = { dispatch, disabled: false, targetTypeFieldEnabled: false, validationErrors, webServicesEnabled: false };
        const { rerender } = render(<HardwareRow {...props} state={{ ...state, boardSelection: hadInteraction(board),
            hardwareHistory: [{ boardKey: 'missing' }] }} />);
        expect(screen.queryByRole('combobox', { name: 'Board history' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Target Board (Optional)' })).toHaveTextContent(board.id.name);

        rerender(<HardwareRow {...props} state={{ ...state, hardwareHistory: [{ boardKey: board.key }] }} />);
        const history = screen.getByRole('combobox', { name: 'Board history' });
        expect(within(history).getAllByRole('option')[0]).toHaveTextContent('Select Board');
        fireEvent.change(history, { target: { value: board.key } });
        expect(dispatch).toHaveBeenCalledWith({ type: 'SELECT_RECENT_HARDWARE', selection: { boardKey: board.key } });
        expect(screen.queryByPlaceholderText('Search')).toBeNull();
    });
});
