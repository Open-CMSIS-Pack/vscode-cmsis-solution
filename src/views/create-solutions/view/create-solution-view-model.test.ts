/**
 * Copyright 2022-2026 Arm Limited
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

import { faker } from '@faker-js/faker';
import { waitTimeout } from '../../../__test__/test-waits';
import { serialisePackId } from '../../../packs/pack-id';
import { serialiseBoardIdWithoutVendor, serialiseDeviceWithoutVendor } from '../../../solutions/solution-serialisers';
import { MockMessageHandler } from '../../__test__/mock-message-handler';
import { TreeViewCategory } from '../../common/components/tree-view';
import { DeviceHardwareOption } from '../cmsis-solution-types';
import { boardHardwareOptionFactory, deviceHardwareOptionFactory } from '../cmsis-solution-types.factories';
import { TargetType } from '../create-solution-dto';
import { IncomingMessage, OutgoingMessage, RequestMessage, RequestMessagePayload } from '../messages';
import { buildNewSolutionMessage, CreateSolutionViewModel } from './create-solution-view-model';
import { CreateSolutionState, initialState } from './state/reducer';

describe('CreateSolutionViewModel', () => {
    let messageListener: jest.Mock;
    let messageHandler: MockMessageHandler<IncomingMessage, OutgoingMessage>;
    let viewModel: CreateSolutionViewModel;

    const getRequests = <T extends RequestMessage['type']>(type: T): Array<Extract<RequestMessage, { type: T }>> =>
        messageListener.mock.calls
            .map(call => call[0] as OutgoingMessage)
            .filter((candidate): candidate is Extract<RequestMessage, { type: T }> => candidate.type === type);

    const getLastRequest = <T extends RequestMessage['type']>(type: T): Extract<RequestMessage, { type: T }> =>
        getRequests(type).at(-1)!;

    const validStateFactory = (device?: DeviceHardwareOption): CreateSolutionState => ({
        ...initialState,
        initGit: false,
        solutionName: { value: 'Solution Name', hadInteraction: true },
        projects: [{ value: { name: 'Project Name', processorName: 'some core', trustzone: 'off' }, hadInteraction: true }],
        solutionLocation: { value: '/solution/location', hadInteraction: true },
        solutionFolder: { value: 'Solution Name', hadInteraction: true },
        targetType: { value: faker.word.noun(), hadInteraction: true },
        deviceSelection: { value: device ?? deviceHardwareOptionFactory(), hadInteraction: true },
        selectedTemplate: {
            value: { type: 'template', value: { name: 'Blank solution', description: '' } },
            hadInteraction: true,
        },
    });

    beforeEach(() => {
        messageListener = jest.fn();
        messageHandler = new MockMessageHandler<IncomingMessage, OutgoingMessage>(messageListener);
        viewModel = new CreateSolutionViewModel(messageHandler);
        viewModel.initialize();
    });

    afterEach(() => viewModel.dispose());

    it('requests initial view data', () => {
        expect(messageListener).toHaveBeenCalledWith(expect.objectContaining({ type: 'GET_PLATFORM' }));
        expect(messageListener).toHaveBeenCalledWith(expect.objectContaining({ type: 'GET_STATE_USE_WEBSERVICES' }));
        expect(messageListener).toHaveBeenCalledWith(expect.objectContaining({ type: 'DATA_GET_TARGETS' }));
        expect(messageListener).toHaveBeenCalledWith(expect.objectContaining({ type: 'DATA_GET_DEFAULT_LOCATION' }));
    });

    it('loads hardware defaults after target data arrives', () => {
        const targetsRequest = getLastRequest('DATA_GET_TARGETS');
        messageHandler.postWindowMessage({
            type: 'TARGET_DATA',
            requestId: targetsRequest.requestId,
            data: { boards: [], devices: [] },
            errors: [],
        });

        expect(messageListener).toHaveBeenCalledWith(expect.objectContaining({ type: 'DATA_GET_HARDWARE_DEFAULTS' }));
    });

    const deliverTargets = () => messageHandler.postWindowMessage({
        type: 'TARGET_DATA',
        requestId: getLastRequest('DATA_GET_TARGETS').requestId,
        data: { boards: [], devices: [] },
        errors: [],
    });

    it('retries hardware defaults after packs finish loading', () => {
        deliverTargets();
        const initial = getLastRequest('DATA_GET_HARDWARE_DEFAULTS').requestId;
        messageHandler.postWindowMessage({ type: 'REFRESH_HARDWARE', resetSelection: false });
        messageHandler.postWindowMessage({ type: 'HARDWARE_DEFAULTS', requestId: initial, data: { board: boardHardwareOptionFactory() } });
        expect(viewModel.getSnapshot().state.boardSelection.value).toBeUndefined();

        deliverTargets();
        const refreshed = getLastRequest('DATA_GET_HARDWARE_DEFAULTS').requestId;
        const board = boardHardwareOptionFactory();
        expect(refreshed).not.toBe(initial);
        messageHandler.postWindowMessage({ type: 'HARDWARE_DEFAULTS', requestId: refreshed, data: { board } });
        expect(viewModel.getSnapshot().state.boardSelection.value).toBe(board);
        expect(viewModel.getSnapshot().state.deviceSelection.value).toBe(board.mountedDevices[0]);
    });

    it('preserves a manual choice on pack refresh and applies the active target on solution load', () => {
        const board = boardHardwareOptionFactory();
        viewModel.dispatch({ type: 'SET_BOARD_SELECTION', boardSelection: board });
        messageHandler.postWindowMessage({ type: 'REFRESH_HARDWARE', resetSelection: false });
        deliverTargets();
        expect(getRequests('DATA_GET_HARDWARE_DEFAULTS')).toHaveLength(0);
        expect(viewModel.getSnapshot().state.boardSelection.value).toBe(board);

        messageHandler.postWindowMessage({ type: 'REFRESH_HARDWARE', resetSelection: true });
        deliverTargets();
        const activeDevice = deviceHardwareOptionFactory();
        messageHandler.postWindowMessage({
            type: 'HARDWARE_DEFAULTS',
            requestId: getLastRequest('DATA_GET_HARDWARE_DEFAULTS').requestId,
            data: { device: activeDevice },
        });
        expect(viewModel.getSnapshot().state.boardSelection.value).toBeUndefined();
        expect(viewModel.getSnapshot().state.deviceSelection.value).toBe(activeDevice);
    });

    it('keeps a recent choice when a startup default arrives late and saves the confirmed pair', () => {
        const board = boardHardwareOptionFactory();
        const device = board.mountedDevices[0];
        deliverTargets();
        messageHandler.postWindowMessage({
            type: 'HARDWARE_HISTORY',
            requestId: getLastRequest('DATA_GET_HARDWARE_HISTORY').requestId,
            history: [{ boardKey: board.key, deviceKey: device.key }],
        });
        const defaults = getLastRequest('DATA_GET_HARDWARE_DEFAULTS');
        viewModel.dispatch({ type: 'SELECT_RECENT_HARDWARE', selection: { boardKey: board.key } });
        const recent = getLastRequest('DATA_SELECT_RECENT_HARDWARE');
        messageHandler.postWindowMessage({ type: 'RECENT_HARDWARE', requestId: recent.requestId, data: { board } });
        messageHandler.postWindowMessage({
            type: 'HARDWARE_DEFAULTS',
            requestId: defaults.requestId,
            data: { device: deviceHardwareOptionFactory() },
        });

        expect(viewModel.getSnapshot().state.boardSelection.value).toBe(board);
        expect(viewModel.getSnapshot().state.deviceSelection.value).toBe(device);
        expect(getRequests('SAVE_HARDWARE_SELECTION').map(request => request.selection)).toEqual([
            { boardKey: board.key, deviceKey: device.key },
        ]);

        viewModel.dispatch({ type: 'CLEAR_BOARD_SELECTION' });
        expect(viewModel.getSnapshot().state.boardSelection.value).toBeUndefined();
        expect(viewModel.getSnapshot().state.deviceSelection.value).toBeUndefined();
        expect(getRequests('SAVE_HARDWARE_SELECTION')).toHaveLength(1);
    });

    it('keeps the displayed target and ignores a late history response after a clear', () => {
        const device = deviceHardwareOptionFactory();
        viewModel.dispatch({ type: 'SET_DEVICE_SELECTION', deviceSelection: device });
        const save = getLastRequest('SAVE_HARDWARE_SELECTION');
        messageHandler.postWindowMessage({ type: 'REFRESH_HARDWARE_HISTORY' });
        messageHandler.postWindowMessage({
            type: 'HARDWARE_HISTORY', requestId: getLastRequest('DATA_GET_HARDWARE_HISTORY').requestId, history: [],
        });
        messageHandler.postWindowMessage({ type: 'HARDWARE_HISTORY', requestId: save.requestId, history: [{ deviceKey: device.key }] });
        expect(viewModel.getSnapshot().state.hardwareHistory).toEqual([]);
        expect(viewModel.getSnapshot().state.deviceSelection.value).toBe(device);
        expect(getRequests('DATA_GET_HARDWARE_DEFAULTS')).toHaveLength(0);
    });

    it('loads compatible examples when hardware changes', () => {
        const device = deviceHardwareOptionFactory();
        viewModel.dispatch({ type: 'SET_DEVICE_SELECTION', deviceSelection: device });

        expect(messageListener).toHaveBeenCalledWith(expect.objectContaining({
            type: 'DATA_GET_DATAMANAGER_APPS',
            device: device.key,
        }));
    });

    it('loads draft details when an example is selected', () => {
        viewModel.selectExample('draft-id');

        expect(messageListener).toHaveBeenCalledWith(expect.objectContaining({
            type: 'DATA_GET_DRAFTPROJECT_INFO',
            id: 'draft-id',
        }));
    });

    it.each([false, true])('keeps compatible built-in templates selectable alongside pack templates (TrustZone: %s)', (supportsTrustZone) => {
        const device = deviceHardwareOptionFactory({
            processors: [{ name: '', core: 'Cortex-M33', supportsTrustZone }],
        });
        viewModel.dispatch({ type: 'SET_DEVICE_SELECTION', deviceSelection: device });
        const draftsRequest = getLastRequest('DATA_GET_DATAMANAGER_APPS');
        const packTemplates = {
            header: 'Local',
            categories: [{ header: 'Templates', categories: [], items: [{ label: 'Pack template', value: 'pack-template' }] }],
            items: [],
        };
        messageHandler.postWindowMessage({
            type: 'DATAMANAGER_APPS_DATA',
            requestId: draftsRequest.requestId,
            data: [packTemplates],
        });

        const templateNames = supportsTrustZone ? ['Blank solution', 'TrustZone solution'] : ['Blank solution'];
        const entries = viewModel.getSnapshot().exampleEntries;
        expect(entries.map(category => category.header)).toEqual(['Local', 'Templates']);
        expect(entries[1].items.map(item => item.label)).toEqual(templateNames);
        expect(entries[0]).toEqual(packTemplates);

        for (const name of templateNames) {
            viewModel.selectExample(`template::${name}`);
            const snapshot = viewModel.getSnapshot();
            expect(snapshot.state.selectedTemplate.value).toEqual({
                type: 'template', value: expect.objectContaining({ name }),
            });
            expect(snapshot.projectRows.map(row => row.project.value.trustzone)).toEqual(
                name === 'TrustZone solution' ? ['secure', 'non-secure'] : ['off'],
            );
        }
    });

    it.each([
        { sources: [] },
        { sources: ['Web'] },
        { sources: ['Local'] },
        { sources: ['Local', 'Web'] },
    ])('places built-in templates after local entries and before web entries ($sources)', ({ sources }) => {
        const datamanagerApps = sources.map(header => ({
            header, categories: [], items: [{ label: `${header} example`, value: `${header}-example` }],
        }));
        viewModel.dispose();
        viewModel = new CreateSolutionViewModel(messageHandler, {
            ...initialState, datamanagerApps, showWebAndUvExamples: { value: true, hadInteraction: true },
        });

        const entries = viewModel.getSnapshot().exampleEntries;
        expect(entries.map(category => category.header)).toEqual([
            ...sources.filter(source => source === 'Local'),
            'Templates',
            ...sources.filter(source => source !== 'Local'),
        ]);
        expect(entries.filter(category => category.header !== 'Templates')).toEqual(datamanagerApps);
    });

    describe('Web and uVision example visibility', () => {
        const group = (header: string, value: string): TreeViewCategory<string> => ({
            header, categories: [], items: [{ label: value, value }],
        });
        const web = group('Web', 'web-example');
        const uv = group('uVision Examples', 'uv-example');
        const template = group('Templates', 'pack-template');
        const local = (...categories: Array<TreeViewCategory<string>>): TreeViewCategory<string> => ({
            header: 'Local', categories, items: [],
        });
        const loadDrafts = (data: Array<TreeViewCategory<string>>) => {
            messageHandler.postWindowMessage({
                type: 'DATAMANAGER_APPS_DATA',
                requestId: getLastRequest('DATA_GET_DATAMANAGER_APPS').requestId,
                data,
            });
        };

        beforeEach(() => viewModel.dispatch({ type: 'SET_DEVICE_SELECTION', deviceSelection: deviceHardwareOptionFactory() }));

        it.each(['Csolution Examples', 'Reference Applications'])(
            'hides optional examples when local %s exist, independently of search', header => {
                const normal = group(header, 'normal-example');
                const drafts = [local(normal, template, uv), web];
                viewModel.dispatch({ type: 'SET_EXAMPLES_TREE_VIEW_SEARCH', search: 'web-example' });
                loadDrafts(drafts);

                expect(viewModel.getSnapshot().state.showWebAndUvExamples.value).toBe(false);
                expect(viewModel.getSnapshot().exampleEntries).toEqual([
                    local(normal, template), expect.objectContaining({ header: 'Templates' }),
                ]);
                expect(viewModel.getSnapshot().state.datamanagerApps).toEqual(drafts);
                viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
                expect(viewModel.getSnapshot().exampleEntries).toEqual([
                    drafts[0], expect.objectContaining({ header: 'Templates' }), web,
                ]);
            },
        );

        it.each([{ categories: [] }, { categories: [template] }])('automatically shows optional examples when only templates or no local entries exist ($categories)', ({ categories }) => {
            loadDrafts([local(...categories, uv), web]);
            expect(viewModel.getSnapshot().state.showWebAndUvExamples.value).toBe(true);
            expect(viewModel.getSnapshot().exampleEntries.at(-1)).toEqual(web);
            viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
            expect(viewModel.getSnapshot().exampleEntries.map(category => category.header)).toEqual(
                categories.length ? ['Local', 'Templates'] : ['Templates'],
            );
        });

        it('preserves manual visibility across reloads, but recalculates for new hardware', () => {
            loadDrafts([local(uv), web]);
            viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
            viewModel.dispatch({ type: 'TOGGLE_ALL_PACK_VERSIONS' });
            loadDrafts([local(uv), web]);
            expect(viewModel.getSnapshot().state.showWebAndUvExamples.value).toBe(false);

            viewModel.dispatch({ type: 'SET_DEVICE_SELECTION', deviceSelection: deviceHardwareOptionFactory() });
            expect(viewModel.getSnapshot().state.datamanagerApps).toEqual([]);
            loadDrafts([web]);
            expect(viewModel.getSnapshot().state.showWebAndUvExamples.value).toBe(true);

            viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
            viewModel.dispatch({ type: 'SET_BOARD_SELECTION', boardSelection: boardHardwareOptionFactory({ mountedDevices: [] }) });
            loadDrafts([local(uv)]);
            expect(viewModel.getSnapshot().state.showWebAndUvExamples.value).toBe(true);
        });

        it('keeps an explicit checked override when a reload adds local examples', () => {
            const normal = group('Csolution Examples', 'normal-example');
            loadDrafts([local(normal), web]);
            viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
            viewModel.dispatch({ type: 'TOGGLE_ALL_PACK_VERSIONS' });
            loadDrafts([local(normal, uv), web]);
            expect(viewModel.getSnapshot().state.showWebAndUvExamples.value).toBe(true);
            expect(viewModel.getSnapshot().exampleEntries.at(-1)).toEqual(web);
        });

        it.each(['web-example', 'uv-example'])('clears a hidden selection and ignores late details (%s)', id => {
            loadDrafts([local(uv), web]);
            viewModel.selectExample(id);
            const request = getLastRequest('DATA_GET_DRAFTPROJECT_INFO');
            const details = { id, name: id, description: '', draftType: 'Example' as const };
            messageHandler.postWindowMessage({ type: 'DRAFTPROJECT_INFO', requestId: request.requestId, data: details });
            expect(viewModel.getSnapshot().state.selectedTemplate.value?.value.name).toBe(id);

            viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
            expect(viewModel.getSnapshot().state.selectedTemplate.value).toBeUndefined();
            expect(viewModel.getSnapshot().state.selectedDraftProjectId).toBe('');
            expect(viewModel.getSnapshot().canCreate).toBe(false);
            messageHandler.postWindowMessage({ type: 'DRAFTPROJECT_INFO', requestId: request.requestId, data: details });
            expect(viewModel.getSnapshot().state.selectedTemplate.value).toBeUndefined();
        });

        it('retains local and built-in template selections when optional examples are hidden', () => {
            loadDrafts([local(template, uv), web]);
            viewModel.selectExample('pack-template');
            messageHandler.postWindowMessage({
                type: 'DRAFTPROJECT_INFO', requestId: getLastRequest('DATA_GET_DRAFTPROJECT_INFO').requestId,
                data: { id: 'pack-template', name: 'Pack template', description: '', draftType: 'Template' },
            });
            viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
            expect(viewModel.getSnapshot().state.selectedTemplate.value?.value.name).toBe('Pack template');

            viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
            viewModel.selectExample('template::Blank solution');
            viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
            expect(viewModel.getSnapshot().state.selectedTemplate.value?.value.name).toBe('Blank solution');
        });

        it('does not restore an example hidden while its details are loading', () => {
            loadDrafts([web]);
            viewModel.selectExample('web-example');
            const request = getLastRequest('DATA_GET_DRAFTPROJECT_INFO');
            viewModel.dispatch({ type: 'TOGGLE_WEB_AND_UV_EXAMPLES' });
            messageHandler.postWindowMessage({
                type: 'DRAFTPROJECT_INFO', requestId: request.requestId,
                data: { id: 'web-example', name: 'Web example', description: '', draftType: 'Example' },
            });
            expect(viewModel.getSnapshot().state.selectedTemplate.value).toBeUndefined();
            expect(viewModel.getSnapshot().state.selectedDraftProjectId).toBe('');
        });
    });

    it('updates existence state for correlated success and conflict responses', async () => {
        const success = viewModel.checkSolutionExists('/location', 'folder');
        const successRequest = getLastRequest('CHECK_SOLUTION_DOES_NOT_EXIST');
        messageHandler.postWindowMessage({
            type: 'REQUEST_SUCCESSFUL',
            requestType: successRequest.type,
            requestId: successRequest.requestId,
        });

        await expect(success).resolves.toBeNull();
        expect(viewModel.getSnapshot().state.solutionExists).toEqual({ type: 'loaded', result: null });

        const failure = viewModel.checkSolutionExists('/location', 'folder');
        const failureRequest = getLastRequest('CHECK_SOLUTION_DOES_NOT_EXIST');
        const solutionConflict = { solutionFolder: 'folder', fileName: 'existing.csolution.yml' };
        messageHandler.postWindowMessage({
            type: 'REQUEST_FAILED',
            requestType: failureRequest.type,
            requestId: failureRequest.requestId,
            errorMessage: 'Selected solution directory folder already contains existing.csolution.yml',
            solutionConflict,
        });

        await expect(failure).resolves.toEqual(solutionConflict);
        expect(viewModel.getSnapshot().state.solutionExists).toEqual({ type: 'loaded', result: solutionConflict });
        expect(viewModel.getSnapshot().canCreate).toBe(false);
    });

    it('ignores a stale existence response', async () => {
        const first = viewModel.checkSolutionExists('/location', 'first-folder');
        const firstRequest = getLastRequest('CHECK_SOLUTION_DOES_NOT_EXIST');
        const second = viewModel.checkSolutionExists('/location', 'second-folder');
        const secondRequest = getLastRequest('CHECK_SOLUTION_DOES_NOT_EXIST');

        messageHandler.postWindowMessage({
            type: 'REQUEST_SUCCESSFUL',
            requestType: secondRequest.type,
            requestId: secondRequest.requestId,
        });
        await second;
        messageHandler.postWindowMessage({
            type: 'REQUEST_FAILED',
            requestType: firstRequest.type,
            requestId: firstRequest.requestId,
            errorMessage: 'Selected solution directory first-folder already contains existing.csolution.yml',
            solutionConflict: { solutionFolder: 'first-folder', fileName: 'existing.csolution.yml' },
        });
        await first;

        expect(viewModel.getSnapshot().state.solutionExists).toEqual({ type: 'loaded', result: null });
    });

    it('ignores stale hardware preview data', () => {
        const firstBoard = boardHardwareOptionFactory();
        const secondBoard = boardHardwareOptionFactory();
        viewModel.dispatch({ type: 'SET_BOARD_PREVIEW', boardPreview: firstBoard });
        const firstRequest = getLastRequest('DATA_GET_BOARD_INFO');
        viewModel.dispatch({ type: 'SET_BOARD_PREVIEW', boardPreview: secondBoard });
        const secondRequest = getLastRequest('DATA_GET_BOARD_INFO');

        messageHandler.postWindowMessage({
            type: 'HARDWARE_INFO',
            requestId: secondRequest.requestId,
            data: { image: 'new-image', memoryInfo: {}, debugInterfacesList: [] },
        });
        messageHandler.postWindowMessage({
            type: 'HARDWARE_INFO',
            requestId: firstRequest.requestId,
            data: { image: 'stale-image', memoryInfo: {}, debugInterfacesList: [] },
        });

        expect(viewModel.getSnapshot().state.hardwareInfo?.image).toBe('new-image');
    });

    it('does not submit when validation fails', async () => {
        const creation = viewModel.createSolution();
        const existenceRequest = getLastRequest('CHECK_SOLUTION_DOES_NOT_EXIST');
        messageHandler.postWindowMessage({
            type: 'REQUEST_SUCCESSFUL',
            requestType: existenceRequest.type,
            requestId: existenceRequest.requestId,
        });

        await creation;

        expect(viewModel.getSnapshot().state.createProgress).toBe('idle');
        expect(getRequests('NEW_SOLUTION')).toHaveLength(0);
        expect(messageListener).not.toHaveBeenCalledWith({ type: 'WEBVIEW_CLOSE' });
    });

    it('closes the webview when creation succeeds', async () => {
        viewModel.dispose();
        const inputState = validStateFactory();
        viewModel = new CreateSolutionViewModel(messageHandler, inputState);
        viewModel.initialize();

        const creation = viewModel.createSolution();
        const existenceRequest = getLastRequest('CHECK_SOLUTION_DOES_NOT_EXIST');
        messageHandler.postWindowMessage({
            type: 'REQUEST_SUCCESSFUL',
            requestType: existenceRequest.type,
            requestId: existenceRequest.requestId,
        });
        await waitTimeout();

        expect(messageListener).toHaveBeenCalledWith({
            ...buildNewSolutionMessage(inputState),
            requestId: expect.any(String),
        });
        const creationRequest = getLastRequest('NEW_SOLUTION');
        messageHandler.postWindowMessage({
            type: 'REQUEST_SUCCESSFUL',
            requestType: creationRequest.type,
            requestId: creationRequest.requestId,
        });
        await creation;

        expect(messageListener).toHaveBeenCalledWith({ type: 'WEBVIEW_CLOSE' });
    });

    it('restores idle progress when creation fails', async () => {
        viewModel.dispose();
        viewModel = new CreateSolutionViewModel(messageHandler, validStateFactory());
        viewModel.initialize();

        const creation = viewModel.createSolution();
        const existenceRequest = getLastRequest('CHECK_SOLUTION_DOES_NOT_EXIST');
        messageHandler.postWindowMessage({
            type: 'REQUEST_SUCCESSFUL',
            requestType: existenceRequest.type,
            requestId: existenceRequest.requestId,
        });
        await waitTimeout();
        const creationRequest = getLastRequest('NEW_SOLUTION');
        messageHandler.postWindowMessage({
            type: 'REQUEST_FAILED',
            requestType: creationRequest.type,
            requestId: creationRequest.requestId,
            errorMessage: 'creation failed',
        });
        await creation;

        expect(viewModel.getSnapshot().state.createProgress).toBe('idle');
        expect(messageListener).not.toHaveBeenCalledWith({ type: 'WEBVIEW_CLOSE' });
    });

    it('does not submit when the preflight check finds a conflict', async () => {
        viewModel.dispose();
        viewModel = new CreateSolutionViewModel(messageHandler, validStateFactory());
        viewModel.initialize();

        const creation = viewModel.createSolution();
        const existenceRequest = getLastRequest('CHECK_SOLUTION_DOES_NOT_EXIST');
        messageHandler.postWindowMessage({
            type: 'REQUEST_FAILED',
            requestType: existenceRequest.type,
            requestId: existenceRequest.requestId,
            errorMessage: 'Selected solution directory Solution Name already contains existing.csolution.yml',
            solutionConflict: { solutionFolder: 'Solution Name', fileName: 'existing.csolution.yml' },
        });
        await creation;

        expect(getRequests('NEW_SOLUTION')).toHaveLength(0);
        expect(viewModel.getSnapshot().state.solutionExists).toEqual({
            type: 'loaded',
            result: { solutionFolder: 'Solution Name', fileName: 'existing.csolution.yml' },
        });
        expect(viewModel.getSnapshot().state.createProgress).toBe('idle');
        expect(messageListener).not.toHaveBeenCalledWith({ type: 'WEBVIEW_CLOSE' });
    });

    it('stores a conflict reported after creation starts', async () => {
        viewModel.dispose();
        viewModel = new CreateSolutionViewModel(messageHandler, validStateFactory());
        viewModel.initialize();

        const creation = viewModel.createSolution();
        const existenceRequest = getLastRequest('CHECK_SOLUTION_DOES_NOT_EXIST');
        messageHandler.postWindowMessage({
            type: 'REQUEST_SUCCESSFUL',
            requestType: existenceRequest.type,
            requestId: existenceRequest.requestId,
        });
        await waitTimeout();
        const creationRequest = getLastRequest('NEW_SOLUTION');
        messageHandler.postWindowMessage({
            type: 'REQUEST_FAILED',
            requestType: creationRequest.type,
            requestId: creationRequest.requestId,
            errorMessage: 'Selected solution directory Solution Name already contains late.csolution.yaml',
            solutionConflict: { solutionFolder: 'Solution Name', fileName: 'late.csolution.yaml' },
        });
        await creation;

        expect(viewModel.getSnapshot().state.solutionExists).toEqual({
            type: 'loaded',
            result: { solutionFolder: 'Solution Name', fileName: 'late.csolution.yaml' },
        });
        expect(viewModel.getSnapshot().canCreate).toBe(false);
        expect(viewModel.getSnapshot().state.createProgress).toBe('idle');
        expect(messageListener).not.toHaveBeenCalledWith({ type: 'WEBVIEW_CLOSE' });
    });

    describe('buildNewSolutionMessage', () => {
        it('creates a NEW_SOLUTION message for valid device hardware inputs', () => {
            const device = deviceHardwareOptionFactory();
            const inputState = validStateFactory(device);

            expect(buildNewSolutionMessage(inputState)).toEqual({
                type: 'NEW_SOLUTION',
                gitInit: false,
                compiler: '',
                solutionName: 'Solution Name',
                projects: [{ name: 'Project Name', processorName: 'some core', trustzone: 'off' }],
                solutionLocation: '/solution/location',
                solutionFolder: 'Solution Name',
                packs: [
                    { pack: serialisePackId(device.pack!), forContext: [], notForContext: [] },
                    { pack: 'ARM::CMSIS', forContext: [], notForContext: [] },
                ],
                targetTypes: [{ type: inputState.targetType.value, device: device.id.name }],
                selectedDraftId: undefined,
                showOpenDialog: false,
            } satisfies RequestMessagePayload);
        });

        it('creates target and pack data for a selected board', () => {
            const device = deviceHardwareOptionFactory();
            const board = boardHardwareOptionFactory({ mountedDevices: [device] });
            const inputState: CreateSolutionState = {
                ...validStateFactory(),
                boardSelection: { value: board, hadInteraction: true },
                deviceSelection: { value: device, hadInteraction: true },
            };
            const output = buildNewSolutionMessage(inputState);
            const expectedTargetType: TargetType = {
                type: inputState.targetType.value,
                board: serialiseBoardIdWithoutVendor({ ...board.id, revision: board.id.revision ?? '' }),
                device: serialiseDeviceWithoutVendor({ ...device.id, processor: '' }),
            };

            expect(output.targetTypes).toEqual([expectedTargetType]);
            expect(output.packs).toEqual([
                { pack: serialisePackId(board.pack!), forContext: [], notForContext: [] },
                { pack: serialisePackId(device.pack!), forContext: [], notForContext: [] },
                { pack: 'ARM::CMSIS', forContext: [], notForContext: [] },
            ]);
        });

        it('maps compiler display names to backend identifiers', () => {
            expect(buildNewSolutionMessage({ ...validStateFactory(), compiler: 'GCC' }).compiler).toBe('GCC');
            expect(buildNewSolutionMessage({ ...validStateFactory(), compiler: 'LLVM' }).compiler).toBe('CLANG');
            expect(buildNewSolutionMessage({ ...validStateFactory(), compiler: 'Arm Compiler 6' }).compiler).toBe('AC6');
        });
    });
});
