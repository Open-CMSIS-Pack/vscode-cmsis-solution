/**
 * Copyright 2020-2026 Arm Limited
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

import * as vscode from 'vscode';
import { BoardData, BoardId, splitBoardId } from '../../data-manager/board-data';
import { DataManager } from '../../data-manager/data-manager';
import { DataSet } from '../../data-manager/dataset';
import { DeviceData, DeviceId, splitDeviceId } from '../../data-manager/device-data';
import { DraftProjectData, DraftProjectFormat, DraftProjectSource, DraftProjectType } from '../../data-manager/draft-project-data';
import { DEFAULT_TARGET_HISTORY_LIMIT } from '../../manifest';
import { LazyPromise } from '@open-cmsis-pack/cmsis-common/lazy';
import { TreeViewCategory, TreeViewItem } from '../common/components/tree-view';
import { buildTreeViewCategories } from '../common/components/tree-view-builder';
import { BoardHardwareOption, DeviceHardwareOption, HardwareInfo, rememberHardware } from './cmsis-solution-types';
import { DraftProjectDetails, HardwareHistory, HardwareKeys, HardwareLists, SelectedHardware } from './create-solution-dto';
import { SemVer } from 'semver';
import { Optional } from '@open-cmsis-pack/cmsis-common/type-helper';

const hardwareHistoryKey = 'createSolution.hardwareHistory';

export class CreateSolutionData {
    private readonly targetTreeCache;
    private readonly deviceMap;
    private readonly boardMap;
    private pendingHardwareSave = Promise.resolve();
    private draftProjects: DataSet<DraftProjectData> | undefined = undefined;
    private draftProjectsQueried: [Optional<BoardId>, Optional<DeviceId>] = [undefined, undefined];

    constructor(
        private readonly context: Pick<vscode.ExtensionContext, 'extensionUri' | 'globalState'>,
        private readonly asWebviewUri: (uri: vscode.Uri) => string,
        private readonly dataManager: DataManager,
        private readonly getActiveTarget: () => { board?: string; device?: string } | undefined = () => undefined,
        private readonly useTargetHistory: () => boolean = () => true,
        private readonly getTargetHistoryLimit: () => number = () => DEFAULT_TARGET_HISTORY_LIMIT,
    ) {
        this.targetTreeCache = new LazyPromise(() => this.generateTargetTree());
        this.deviceMap = new LazyPromise(() => this.dataManager.getAllDevices());
        this.boardMap = new LazyPromise(() => this.dataManager.getAllBoards());
    }

    public reset() {
        this.resetHardware();
    }

    public resetHardware() {
        this.draftProjects = undefined;
        this.targetTreeCache.reset();
        this.deviceMap.reset();
        this.boardMap.reset();
    }

    public async getTargets(): Promise<{ data: HardwareLists; errors: string[] }> {
        return { data: await this.targetTreeCache, errors: this.dataManager.errors };
    }

    public async getHardwareHistory(): Promise<HardwareHistory> {
        await this.pendingHardwareSave;
        return this.useTargetHistory() ? this.getStoredHardwareHistory().slice(0, this.targetHistoryLimit) : [];
    }

    public saveHardwareSelection(selection: HardwareKeys): Promise<void> {
        if (!this.useTargetHistory()) {
            return Promise.resolve();
        }
        return this.queueHistoryUpdate(() => {
            const history = rememberHardware(this.getStoredHardwareHistory(), selection);
            return this.context.globalState.update(hardwareHistoryKey, history.slice(0, this.targetHistoryLimit));
        });
    }

    public trimHardwareHistory(): Promise<void> {
        const limit = this.targetHistoryLimit;
        return this.queueHistoryUpdate(() => {
            const history = this.getStoredHardwareHistory();
            if (history.length > limit) {
                return this.context.globalState.update(hardwareHistoryKey, history.slice(0, limit));
            }
            return undefined;
        });
    }

    public clearHardwareHistory(): Promise<void> {
        return this.queueHistoryUpdate(() => this.context.globalState.update(hardwareHistoryKey, undefined));
    }

    private get targetHistoryLimit(): number {
        const limit = this.getTargetHistoryLimit();
        return Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_TARGET_HISTORY_LIMIT;
    }

    private getStoredHardwareHistory(): HardwareHistory {
        return this.context.globalState.get<HardwareHistory>(hardwareHistoryKey) ?? [];
    }

    private queueHistoryUpdate(update: () => Thenable<void> | void): Promise<void> {
        const save = this.pendingHardwareSave.then(update);
        this.pendingHardwareSave = save.catch(() => undefined);
        return save;
    }

    public async getHardwareDefaults(getConnectedBoard: () => Promise<string | undefined>): Promise<SelectedHardware> {
        const target = this.getActiveTarget();
        if (target) {
            const boardKey = await this.findBoardKey(target.board);
            if (boardKey) {
                const { board } = await this.resolveHardware({ boardKey });
                const deviceId = splitDeviceId(target.device);
                const device = board?.mountedDevices.find(({ id }) =>
                    deviceId && id.name === deviceId.name && (!deviceId.vendor || id.vendor === deviceId.vendor),
                );
                return { board, device };
            }
            return this.resolveHardware({ deviceKey: await this.findDeviceKey(target.device) });
        }

        for (const selection of await this.getHardwareHistory()) {
            const hardware = await this.resolveHardware(selection);
            if (hardware.board || hardware.device) {
                return hardware;
            }
        }

        return this.resolveHardware({ boardKey: await this.findBoardKey(await getConnectedBoard()) });
    }

    private async findBoardKey(reference?: string): Promise<string | undefined> {
        const id = splitBoardId(reference);
        if (!id) {
            return undefined;
        }
        return (await this.boardMap).toArray().find(({ name, vendor, revision }) =>
            name === id.name && (!id.vendor || vendor === id.vendor) && (!id.revision || revision === id.revision),
        )?.id.key;
    }

    private async findDeviceKey(reference?: string): Promise<string | undefined> {
        const id = splitDeviceId(reference);
        if (!id) {
            return undefined;
        }
        return (await this.deviceMap).toArray().find(({ name, vendor }) =>
            name === id.name && (!id.vendor || vendor === id.vendor),
        )?.id.key;
    }

    public async resolveHardware({ boardKey, deviceKey }: HardwareKeys): Promise<SelectedHardware> {
        const boardData = boardKey ? (await this.boardMap).get(boardKey) : undefined;
        if (boardData) {
            const board = await this.createBoardOption(boardData);
            return { board, device: board.mountedDevices.find(device => device.key === deviceKey) };
        }

        const device = deviceKey ? (await this.deviceMap).get(deviceKey) : undefined;
        return device ? { device: await this.createDeviceOption(device) } : {};
    }

    private async generateTargetTree(): Promise<HardwareLists> {
        const createDeviceItem = (device: DeviceData) : DeviceHardwareOption => {
            return {
                id: { name: device.name, vendor: device.vendor },
                key: device.id.key,
                pack: undefined,
                processors: [],
            };
        };

        const boardLabel = (board: BoardData) => {
            let label = board.name;
            if ((board.revision?.length ?? 0) > 0) {
                label = label.concat(` (${board.revision})`);
            }
            return label;
        };

        const createBoardItem = (board: BoardData) : BoardHardwareOption => {
            return {
                id: { name: board.name, vendor: board.vendor, revision: board.revision ?? '' },
                key: board.id.key,
                pack: undefined,
                mountedDevices: [],
            };
        };

        const [deviceMap, boardMap] = await Promise.all([this.deviceMap, this.boardMap]);
        const devices = buildTreeViewCategories(deviceMap, d => ({ label: d.name, value: createDeviceItem(d) }), d => d.vendor, d => d.family);
        const boards = buildTreeViewCategories(boardMap, b => ({ label: boardLabel(b), value: createBoardItem(b) }), b => b.vendor);

        return { devices, boards };
    }

    private async createDeviceOption(device: DeviceData): Promise<DeviceHardwareOption> {
        const [pack, processors] = await Promise.all([device.pack, device.processors]);
        return {
            id: { name: device.name, vendor: device.vendor },
            key: device.id.key,
            pack: { name: pack?.name ?? '', vendor: pack?.vendor ?? '', version: pack?.version ?? '' },
            processors: processors.map(p => ({ name: p.name, core: p.core, supportsTrustZone: p.trustzone === true })),
        };
    }

    private async createBoardOption(board: BoardData): Promise<BoardHardwareOption> {
        const [pack, deviceMap, devices] = await Promise.all([board.pack, this.deviceMap, board.devices]);
        const mountedDevices = devices.map(id => deviceMap.get(id)).filter(device => device !== undefined);
        return {
            id: { vendor: board.vendor, name: board.name, revision: board.revision ?? '' },
            key: board.id.key,
            pack: { name: pack?.name ?? '', vendor: pack?.vendor ?? '', version: pack?.version ?? '' },
            mountedDevices: await Promise.all(mountedDevices.map(device => this.createDeviceOption(device))),
        };
    }

    public async getBoardInfo(boardKey: string): Promise<HardwareInfo | undefined> {
        const boardData = (await this.boardMap).get(boardKey);
        if (boardData) {
            const boardInfo = await this.createBoardOption(boardData);
            const firstDevice = boardInfo.mountedDevices[0];
            const memories = (firstDevice && await (await this.deviceMap).get(firstDevice.key)?.memories) || [];

            return {
                image: await this.getImage(await boardData?.image),
                memoryInfo: Object.fromEntries(memories.map(m => [ m.name, { size: m.size, count: 1 } ])),
                debugInterfacesList: await boardData.debugInterfaces,
                boardInfo,
            };
        }
        return undefined;
    }

    public async getDeviceInfo(deviceKey: string): Promise<HardwareInfo | undefined> {
        const device = (await this.deviceMap).get(deviceKey);
        if (device) {
            return {
                image: this.getImagePlaceholderPath(),
                debugInterfacesList: [],
                memoryInfo: Object.fromEntries((await device.memories).map(m => [ m.name, { size: m.size, count: 1 } ])),
                deviceInfo: await this.createDeviceOption(device),
            };
        }
        return undefined;
    }

    protected listedDraftProjects(draftProjects: DataSet<DraftProjectData>, fromAllPackVersions: boolean) : DraftProjectData[] {
        if (fromAllPackVersions) {
            return draftProjects.toArray();
        }
        const listedDrafts = [...draftProjects
            .toArray()
            .groupedBy(draft => draft.pack?.familyKey ?? '')
            .mapValues((drafts, key) => {
                if (key === '') {
                    return drafts;
                }
                const latestVersion = drafts
                    .map(d => d.pack?.version)
                    .filter(v => v !== undefined)
                    .sort((a, b) => {
                        const verA = new SemVer(a);
                        const verB = new SemVer(b);
                        return verB.compare(verA);
                    })
                    .at(0);
                return drafts.filter(draft => draft.pack?.version === latestVersion);
            })].flatMap(([, drafts]) => drafts);
        return listedDrafts;
    }

    public async getDraftProjects(deviceId?: string, boardId?: string, fromAllPackVersions?: boolean): Promise<Array<TreeViewCategory<string>>> {
        const board = (await this.boardMap).id(boardId);
        const device = (await this.deviceMap).id(deviceId);

        if (this.draftProjects === undefined || this.draftProjectsQueried[0]?.key !== board?.key || this.draftProjectsQueried[1]?.key !== device?.key) {
            this.draftProjectsQueried = [board, device];
            this.draftProjects = await this.dataManager.getDraftProjects(board, device);
        }

        const listedDrafts = this.listedDraftProjects(this.draftProjects, fromAllPackVersions ?? false);

        return this.generateDraftTree(new DataSet(listedDrafts));
    }

    private generateDraftTree(drafts: DataSet<DraftProjectData>) {
        const categoryMain = (draft: DraftProjectData): [string, number] => {
            switch (draft.draftSource) {
                case DraftProjectSource.Local:
                    return ['Local', 0];
                case DraftProjectSource.Web:
                    return ['Web', 1];
                default:
                    return ['Other', 100];
            }
        };

        const categorySub = (draft: DraftProjectData): [string, number] => {
            switch (draft.draftType) {
                case DraftProjectType.Example:
                    switch (draft.format) {
                        case DraftProjectFormat.Csolution:
                            return ['Csolution Examples', 0];
                        case DraftProjectFormat.uVision:
                            return ['uVision Examples', 3];
                    }
                    return ['Other Examples', 100];
                case DraftProjectType.RefApp:
                    return ['Reference Applications', 1];
                case DraftProjectType.Template:
                    return ['Templates', 2];
            }
        };

        const itemBuilder = (d: DraftProjectData): TreeViewItem<string> => {
            const packId = d.pack?.key;
            return {
                label: d.name,
                value: d.id.key,
                tooltip: d.description + (packId ? `\n(Pack: ${packId})` : ''),
            };
        };

        return buildTreeViewCategories(drafts, itemBuilder, categoryMain, categorySub);
    }

    public async getDraftProject(id: string): Promise<DraftProjectData | undefined> {
        if (this.draftProjects) {
            return this.draftProjects.get(id);
        }
        return undefined;
    }

    public async getDraftProjectInfo(id: string): Promise<DraftProjectDetails | undefined> {
        const draftProject = await this.getDraftProject(id);
        if (draftProject) {
            return {
                id,
                name: draftProject.name,
                description: draftProject.description,
                draftType: draftProject.draftType,
            };
        }
        return undefined;
    }

    public async getImage(imagePath?: string) {
        if (imagePath) {
            let imageUri = vscode.Uri.file(imagePath);
            try {
                if (imagePath.match(/^[^/]+:\/\//)) {
                    imageUri = vscode.Uri.parse(imagePath, true);
                }
            } catch {
                // Ignore errors
            }
            if (imageUri.scheme === 'file') {
                const imageData : Uint8Array = await vscode.workspace.fs.readFile(imageUri);
                const base64 = Buffer.from(imageData).toString('base64');
                const ext = imageUri.path.split('.').pop() || 'png'; // Default to png if no extension
                return `data:image/${ext};base64,${base64}`;
            }
            return imageUri.toString();
        }
        return this.getImagePlaceholderPath();
    }

    public getImagePlaceholderPath(): string {
        // Get the local file path of the image
        const isDarkTheme = vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark;
        const svgPath = isDarkTheme ? 'hardware-placeholder-dark.svg' : 'hardware-placeholder-light.svg';

        const imageUri = vscode.Uri.joinPath(this.context.extensionUri, 'media', svgPath);
        return this.asWebviewUri(imageUri);
    }

}
