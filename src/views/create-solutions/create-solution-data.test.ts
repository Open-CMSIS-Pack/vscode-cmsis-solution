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

import '@open-cmsis-pack/cmsis-common/map';

import { ExtensionContext } from 'vscode';
import { CreateSolutionData } from './create-solution-data';
import { boardDataFactory, dataManagerFactory, deviceDataFactory, draftProjectDataFactory, generateDraftProjectData } from '../../data-manager/data-manager.factories';
import path from 'path';

import * as vscode from 'vscode';
import { DraftProjectData, DraftProjectFormat, DraftProjectSource, DraftProjectType } from '../../data-manager/draft-project-data';
import { DataSet } from '../../data-manager/dataset';
import { PackId } from '../../data-manager/pack-data';
import { vscodeMomentoFactory } from '../../vscode-api/memento.factories';

const EXTENSION_URI = vscode.Uri.file(path.join(__dirname, '..', '..', '..'));

class CreateSolutionDataTestable extends CreateSolutionData {
    public listedDraftProjects(draftProjects: DataSet<DraftProjectData>, fromAllPackVersions: boolean) : DraftProjectData[] {
        return super.listedDraftProjects(draftProjects, fromAllPackVersions);
    }
}

describe('CreateSolutionData', () => {
    const createTestee = () : [CreateSolutionDataTestable, {
            contextMock: Pick<ExtensionContext, 'extensionUri' | 'globalState'>,
            asWebviewUriMock: jest.MockedFunction<(uri: vscode.Uri) => string>,
            dataManagerMock: ReturnType<typeof dataManagerFactory>,
            readFileMock: jest.Spied<typeof vscode.workspace.fs.readFile>
        }] => {
        const contextMock = {
            extensionUri: EXTENSION_URI,
            globalState: vscodeMomentoFactory(),
        };
        const asWebviewUriMock = jest.fn((uri: vscode.Uri) => uri.with({ scheme: 'vscode-resource' }).toString());
        const dataManagerMock = dataManagerFactory();
        const testee = new CreateSolutionDataTestable(
            contextMock,
            asWebviewUriMock,
            dataManagerMock,
        );
        const readFileMock = jest.spyOn(vscode.workspace.fs, 'readFile').mockResolvedValue(Buffer.from('test-image-data'));
        return [testee, { contextMock, asWebviewUriMock, dataManagerMock, readFileMock }];
    };

    it('restores the most recent standalone selection and keeps recent hardware across views', async () => {
        const [testee, { contextMock, asWebviewUriMock, dataManagerMock }] = createTestee();
        const mounted = deviceDataFactory({ name: 'STM32U585AI', vendor: 'STMicroelectronics' });
        const standalone = deviceDataFactory({ name: 'ARMCM33', vendor: 'ARM' });
        const board = boardDataFactory({
            name: 'B-U585I-IOT02A',
            vendor: 'STMicroelectronics',
            devices: Promise.resolve([mounted.id]),
        });
        dataManagerMock.getAllBoards.mockResolvedValue(new DataSet([board]));
        dataManagerMock.getAllDevices.mockResolvedValue(new DataSet([mounted, standalone]));

        await Promise.all([
            testee.saveHardwareSelection({ deviceKey: standalone.id.key }),
            testee.saveHardwareSelection({ boardKey: board.id.key, deviceKey: mounted.id.key }),
            testee.saveHardwareSelection({ deviceKey: standalone.id.key }),
        ]);
        const reopenedView = new CreateSolutionData(contextMock, asWebviewUriMock, dataManagerMock);
        const connectedBoard = jest.fn().mockResolvedValue(board.name);

        expect(await reopenedView.getHardwareHistory()).toEqual([
            { deviceKey: standalone.id.key },
            { boardKey: board.id.key, deviceKey: mounted.id.key },
        ]);
        expect(await reopenedView.getHardwareDefaults(connectedBoard)).toEqual({
            device: expect.objectContaining({ key: standalone.id.key }),
        });
        expect(connectedBoard).not.toHaveBeenCalled();
    });

    it('keeps the ten newest selections and moves a reselected target to the front', async () => {
        const [data, { contextMock, asWebviewUriMock, dataManagerMock }] = createTestee();
        const board = { boardKey: 'B-U585I-IOT02A', deviceKey: 'STM32U585AI' };
        const devices = Array.from({ length: 10 }, (_, index) => ({ deviceKey: `Device ${index + 1}` }));
        const reselected = devices[4];

        await Promise.all([board, ...devices, reselected].map(selection => data.saveHardwareSelection(selection)));

        const reopenedView = new CreateSolutionData(contextMock, asWebviewUriMock, dataManagerMock, undefined, undefined, () => 20);
        expect(await reopenedView.getHardwareHistory()).toEqual([reselected, ...devices.filter(device => device !== reselected).reverse()]);
    });

    it('bounds legacy history on read and persists the trimmed history', async () => {
        const [, { contextMock, asWebviewUriMock, dataManagerMock }] = createTestee();
        const board = { boardKey: 'B-U585I-IOT02A', deviceKey: 'STM32U585AI' };
        const device = { deviceKey: 'ARMCM33' };
        await contextMock.globalState.update('createSolution.hardwareHistory', [board, device]);
        let limit = 1;
        const data = new CreateSolutionData(contextMock, asWebviewUriMock, dataManagerMock, undefined, undefined, () => limit);

        expect(await data.getHardwareHistory()).toEqual([board]);
        await data.trimHardwareHistory();
        limit = 2;
        expect(await data.getHardwareHistory()).toEqual([board]);
    });

    it.each([true, false])('uses the loaded target and configured mounted device with history enabled = %s', async enabled => {
        const [testee, { contextMock, asWebviewUriMock, dataManagerMock }] = createTestee();
        const first = deviceDataFactory({ name: 'STM32H747XI', vendor: 'STMicroelectronics' });
        const second = deviceDataFactory({ name: 'STM32H757XI', vendor: 'STMicroelectronics' });
        const board = boardDataFactory({
            name: 'STM32H757I-EVAL',
            vendor: 'STMicroelectronics',
            revision: 'Rev A',
            devices: Promise.resolve([first.id, second.id]),
        });
        dataManagerMock.getAllBoards.mockResolvedValue(new DataSet([board]));
        dataManagerMock.getAllDevices.mockResolvedValue(new DataSet([first, second]));
        await testee.saveHardwareSelection({ deviceKey: first.id.key });

        const viewWithSolution = new CreateSolutionData(contextMock, asWebviewUriMock, dataManagerMock, () => ({
            board: 'STM32H757I-EVAL:Rev A',
            device: 'STM32H757XI:CM7',
        }), () => enabled);
        expect(await viewWithSolution.getHardwareDefaults(jest.fn())).toEqual({
            board: expect.objectContaining({ key: board.id.key }),
            device: expect.objectContaining({ key: second.id.key }),
        });
    });

    it('skips saved defaults and new entries while history is disabled, then restores the previous history', async () => {
        const [enabled, { contextMock, asWebviewUriMock, dataManagerMock }] = createTestee();
        const saved = deviceDataFactory({ name: 'ARMCM33' });
        const connected = boardDataFactory({ name: 'Connected Board' });
        dataManagerMock.getAllDevices.mockResolvedValue(new DataSet([saved]));
        dataManagerMock.getAllBoards.mockResolvedValue(new DataSet([connected]));
        await enabled.saveHardwareSelection({ deviceKey: saved.id.key });

        const disabled = new CreateSolutionData(contextMock, asWebviewUriMock, dataManagerMock, undefined, () => false);
        await disabled.saveHardwareSelection({ boardKey: connected.id.key });
        expect(await disabled.getHardwareHistory()).toEqual([]);
        expect(await disabled.getHardwareDefaults(async () => connected.name)).toEqual({
            board: expect.objectContaining({ key: connected.id.key }),
        });
        expect(await enabled.getHardwareHistory()).toEqual([{ deviceKey: saved.id.key }]);
        await disabled.clearHardwareHistory();
        expect(await enabled.getHardwareHistory()).toEqual([]);
    });

    it('clears both kinds of hardware after pending saves and can record another selection', async () => {
        const [data] = createTestee();
        await Promise.all([
            data.saveHardwareSelection({ deviceKey: 'ARMCM33' }),
            data.saveHardwareSelection({ boardKey: 'Board', deviceKey: 'Mounted' }),
            data.clearHardwareHistory(),
        ]);
        expect(await data.getHardwareHistory()).toEqual([]);
        await data.saveHardwareSelection({ deviceKey: 'ARMCM55' });
        expect(await data.getHardwareHistory()).toEqual([{ deviceKey: 'ARMCM55' }]);
    });

    describe('getImage', () => {
        test('should return placeholder image', async () => {
            const [testee, ] = createTestee();

            const expectedImage = vscode.Uri.joinPath(EXTENSION_URI, 'media', 'hardware-placeholder-dark.svg').with({ scheme: 'vscode-resource' }).toString();
            const result = await testee.getImage();
            expect(result).toBe(expectedImage);
        });

        test('should return local Unix file path image as base64', async () => {
            const [testee, { readFileMock }] = createTestee();

            const imagePath = '/path/to/image.svg';
            const result = await testee.getImage(imagePath);

            expect(result).toBe('data:image/svg;base64,dGVzdC1pbWFnZS1kYXRh');
            expect(readFileMock).toHaveBeenCalledWith(vscode.Uri.file(imagePath));
        });

        test('should return local file-uri image as base64', async () => {
            const [testee, { readFileMock }] = createTestee();

            const imageUri = 'file://path/to/image.svg';
            const result = await testee.getImage(imageUri);

            expect(result).toBe('data:image/svg;base64,dGVzdC1pbWFnZS1kYXRh');
            expect(readFileMock).toHaveBeenCalledWith(vscode.Uri.parse(imageUri));
        });

        test('should return local Windows file path image as base64', async () => {
            const [testee, { readFileMock }] = createTestee();

            const imagePath = 'C:/path/to/image.svg';
            const result = await testee.getImage(imagePath);

            expect(result).toBe('data:image/svg;base64,dGVzdC1pbWFnZS1kYXRh');
            expect(readFileMock).toHaveBeenCalledWith(vscode.Uri.file(imagePath));
        });

        test('should return remote uri', async () => {
            const [testee, { readFileMock }] = createTestee();

            const imageUrl = 'https://example.com/path/to/image.svg';
            const result = await testee.getImage(imageUrl);

            expect(result).toBe(imageUrl);
            expect(readFileMock).not.toHaveBeenCalled();
        });

    });

    it('orders examples before reference applications and templates within each source', async () => {
        const [testee, { dataManagerMock }] = createTestee();
        dataManagerMock.getAllBoards.mockResolvedValue(new DataSet([]));
        dataManagerMock.getAllDevices.mockResolvedValue(new DataSet([]));
        const drafts = [DraftProjectSource.Web, DraftProjectSource.Local].flatMap(draftSource => [
            { name: 'Template', draftType: DraftProjectType.Template, format: DraftProjectFormat.Csolution },
            { name: 'Reference application', draftType: DraftProjectType.RefApp, format: DraftProjectFormat.Csolution },
            { name: 'Legacy example', draftType: DraftProjectType.Example, format: DraftProjectFormat.uVision },
            { name: 'Example', draftType: DraftProjectType.Example, format: DraftProjectFormat.Csolution },
        ].map(draft => draftProjectDataFactory({ ...draft, name: `${draftSource} ${draft.name}`, draftSource })));
        dataManagerMock.getDraftProjects.mockResolvedValue(new DataSet(drafts));

        const tree = await testee.getDraftProjects();

        expect(tree.map(category => category.header)).toEqual(['Local', 'Web']);
        for (const category of tree) {
            expect(category.categories.map(child => child.header)).toEqual([
                'Csolution Examples', 'Reference Applications', 'Templates', 'uVision Examples',
            ]);
            expect(category.categories.flatMap(child => child.items.map(item => item.label))).toEqual([
                `${category.header} Example`, `${category.header} Reference application`,
                `${category.header} Template`, `${category.header} Legacy example`,
            ]);
        }
    });

    describe('listedDraftProjects', () => {
        test('should list draft projects from all pack versions', () => {
            const [testee, ] = createTestee();

            const draftsV1 = generateDraftProjectData(3, {
                pack: new PackId('VendorA', 'PackX', '1.0.0'),
            });
            const draftsV2 = generateDraftProjectData(2, {
                pack: new PackId('VendorA', 'PackX', '2.0.0'),
            });
            const draftProjects = new DataSet<DraftProjectData>([...draftsV1, ...draftsV2]);

            const listed = testee.listedDraftProjects(draftProjects, true);
            expect(listed).toEqual(expect.arrayContaining([...draftsV1, ...draftsV2]));
        });

        test('should list draft projects from latest pack version only', () => {
            const [testee, ] = createTestee();

            const draftsV1 = generateDraftProjectData(3, {
                pack: new PackId('VendorA', 'PackX', '1.0.0'),
            });
            const draftsV2dev = generateDraftProjectData(2, {
                pack: new PackId('VendorA', 'PackX', '2.0.0-dev3'),
            });
            const draftsV2 = generateDraftProjectData(2, {
                pack: new PackId('VendorA', 'PackX', '2.0.0'),
            });
            const draftProjects = new DataSet<DraftProjectData>([...draftsV1, ...draftsV2, ...draftsV2dev]);

            const listed = testee.listedDraftProjects(draftProjects, false);
            expect(listed).toEqual(expect.arrayContaining([...draftsV2]));
        });
    });

});
