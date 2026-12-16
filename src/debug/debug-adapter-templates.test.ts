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

import { CTreeItem } from '@open-cmsis-pack/cmsis-common/tree-item';
import { DebuggerWrap } from '../solutions/files/csolution-wrap';
import { DebugAdapterSections } from './debug-adapter-sections';
import { UISection } from './debug-adapters-yaml-file';
import { effectiveDebugConfiguration, expandAdapterSections, templateDevice, type DeviceWithTrace } from './debug-adapter-templates';
import { sectionStoragePath } from './section-yaml-binding';

/** Reusable registry definition covering conditional and projected sequence entries. */
const definitions: UISection[] = [{
    section: 'Interface', options: [{ name: 'Protocol', 'yml-node': 'protocol', type: 'enum', default: 'swd', values: [] }],
}, {
    section: 'Trace', 'yml-node': { name: 'trace', kind: 'sequence' }, options: [], subsections: [{
        section: 'Serial Wire', condition: '${{ device.trace.serialwire && config.protocol === "swd" }}',
        'condition-message': 'SWD and device support are required.',
        usage: 'available', select: true,
        'yml-node': { name: 'swo-uart', select: { node: 'mode', selected: 'file', unselected: 'off' } },
        options: [],
    }, {
        section: 'Buffer${{ device.trace.tracebuffer.name ? " " + device.trace.tracebuffer.name : "" }}',
        description: '${{ device.trace.tracebuffer.start }} / ${{ device.trace.tracebuffer.size }} / ${{ device.trace.tracebuffer.length }}',
        usage: 'available', select: true,
        'yml-node': { name: 'trace-buffer', value: '${{ device.trace.tracebuffer.name }}', select: { node: 'mode', selected: 'file', unselected: 'off' } },
        options: [{ name: 'Clock', 'yml-node': 'clock', type: 'number', default: 2, scale: 1000 }],
    }],
}];

/** Exercises optional processor selectors using ordinary recursive section declarations. */
const processorDefinitions: UISection[] = [{
    section: 'Telnet', 'yml-node': { name: 'telnet', kind: 'sequence' }, select: false, options: [],
    subsections: [{
        section: '${{ processors.name }}', collapsible: false,
        'yml-node': { name: 'pname', value: '${{ processors.name }}', optional: true },
        options: [{ name: 'Mode', 'yml-node': 'mode', type: 'string', default: 'monitor' }],
    }],
}];

/** Creates processor settings whose device metadata is independent of the effective processor selection. */
function processorModel(data: object = {}, names: string[] = [], declarations = processorDefinitions) {
    const item = new CTreeItem('debugger');
    item.fromObject(data);
    const debuggerWrap = new DebuggerWrap(item);
    const device: DeviceWithTrace = { id: 'D', processors: [
        { name: 'Core0', core: 'Cortex-M4' }, { name: 'Core1', core: 'Cortex-M0' },
    ] };
    const settings = new DebugAdapterSections(declarations, () => debuggerWrap, () => debuggerWrap, device, names);
    return { item, debuggerWrap, settings };
}

/** Constructs real storage and a model whose evaluations follow subsequent in-memory edits. */
function model(data: object = {}, device?: DeviceWithTrace) {
    const item = new CTreeItem('debugger');
    item.fromObject(data);
    const debuggerWrap = new DebuggerWrap(item);
    const settings = new DebugAdapterSections(definitions, () => debuggerWrap, () => debuggerWrap, device);
    const trace = () => settings.sections[1];
    return { item, debuggerWrap, settings, trace };
}

/** Finds the stable model identity assigned to an expanded selector. */
function bufferId(name: string | null): string {
    return JSON.stringify(['trace-buffer', name]);
}

describe('device-aware registry templates', () => {
    it('resolves nested fields in processor scope and enforces computed ranges on writes', () => {
        const item = new CTreeItem('debugger');
        item.fromObject({ limit: 4, cores: [{ pname: 'Core0' }] });
        const wrap = new DebuggerWrap(item);
        const settings = new DebugAdapterSections([{
            section: 'Cores', 'yml-node': { name: 'cores', kind: '${{ "sequence" }}' }, options: [],
            subsections: [{
                section: '${{ processors.name }}',
                collapsible: '${{ false }}',
                'yml-node': { name: 'pname', value: '${{ processors.name }}', optional: '${{ true }}' },
                options: [{
                    name: 'Clock ${{ processors.name }}', type: '${{ "number" }}', 'yml-node': '${{ "clock" }}',
                    default: '${{ config.limit - 1 }}', scale: '${{ 1000 }}',
                    range: [1, '${{ Math.min(10, config.limit ?? 10) }}'],
                }],
            }],
        }], () => wrap, () => wrap, undefined, ['Core0']);
        const core = settings.sections[0].subsections![0];
        expect(core).toMatchObject({ section: 'Core0', collapsible: false, options: [{
            name: 'Clock Core0', type: 'number', range: [1, 4], default: 3, scale: 1000,
        }] });
        settings.setParameter('cores', [core.id!], 'clock', 5000);
        expect(item.toObject()).toEqual({ limit: 4, cores: [{ pname: 'Core0' }] });
        settings.setParameter('cores', [core.id!], 'clock', 4000);
        expect(item.toObject()).toEqual({ limit: 4, cores: [{ pname: 'Core0', clock: 4000 }] });
    });

    it('accepts computed collections as typed data and normalizes choices after expansion', () => {
        const context = { config: { label: '${{ 2 + 2 }}' }, device: templateDevice() };
        const sections = expandAdapterSections([{
            section: 'General', options: '${{ [{name: config.label, type: "enum", "yml-node": "mode", values: ["swd"]}] }}',
            subsections: '${{ [{section: "Nested", options: []}] }}',
        }], context);
        expect(sections[0]).toMatchObject({ options: [{
            name: '${{ 2 + 2 }}', values: [{ name: 'swd', value: 'swd' }],
        }], subsections: [{ section: 'Nested', options: [] }] });
        expect(expandAdapterSections('${{ config.sections }}', {
            ...context, config: { sections },
        })).toMatchObject(sections);
    });

    it('resolves dependent defaults independently of order and honors explicit values', () => {
        const declarations = [{
            section: 'Defaults', options: [
                { name: 'A', type: 'number', 'yml-node': 'a', default: '${{ config.b + 1 }}' },
                { name: 'B', type: 'number', 'yml-node': 'b', default: '${{ config.c + 1 }}' },
                { name: 'C', type: 'number', 'yml-node': 'c', default: 1 },
            ],
        }];
        const context = { config: { c: 4 }, device: templateDevice() };
        expect(effectiveDebugConfiguration(expandAdapterSections(declarations, context), context.config))
            .toEqual({ a: 6, b: 5, c: 4 });
    });

    it('validates whole-range results and keeps neighboring options usable', () => {
        const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const sections = expandAdapterSections([{
                section: 'Clock', options: [
                    { name: 'Valid', type: 'number', 'yml-node': 'valid', range: '${{ [1, 10] }}' },
                    { name: 'Reversed', type: 'number', 'yml-node': 'reversed', range: '${{ [10, 1] }}' },
                ],
            }], { config: {}, device: templateDevice() });
            expect(sections[0].options).toEqual([{ name: 'Valid', type: 'number', 'yml-node': 'valid', range: [1, 10] }]);
            expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('Clock'), expect.any(Error));
        } finally {
            diagnostic.mockRestore();
        }
    });

    it('reports a nonconverging computed default by its configuration key', () => {
        expect(() => expandAdapterSections([{
            section: 'General', options: [{
                name: 'Clock', type: 'number', 'yml-node': 'clock', default: '${{ (config.clock ?? 0) + 1 }}',
            }],
        }], { config: {}, device: templateDevice() })).toThrow('defaults do not converge: clock');
    });

    it('expands legacy processor options after resolving the flag and option list', () => {
        const sections = expandAdapterSections([{
            section: 'Ports', 'pname-options': '${{ true }}',
            options: '${{ [{name: "Port", type: "string", "yml-node": "port"}] }}',
        }], { config: {}, device: templateDevice() }, undefined, undefined, ['core0', 'core1']);
        expect(sections[0].options.map(option => option.pname)).toEqual(['core0', 'core1']);
    });

    it('defaults only absent trace metadata and retains all device properties', () => {
        const device: DeviceWithTrace = { id: 'Device', family: 'Family', processors: [{ core: 'Cortex-M4' }], trace: { serialwire: false, tracebuffer: [] } };
        expect(templateDevice().trace).toEqual({ serialwire: true, tracebuffer: [{}] });
        expect(templateDevice({ id: 'Device', trace: {} }).trace).toEqual({ serialwire: false, tracebuffer: [] });
        expect(templateDevice(device)).toEqual(device);
        expect(device.trace).toEqual({ serialwire: false, tracebuffer: [] });
    });

    it('keeps projected labels, addresses and sizes correlated without narrowing the source array', () => {
        const device: DeviceWithTrace = { id: 'D', trace: { tracebuffer: [
            { name: 'MTB', start: 4096, size: 128 }, { name: 'ETF', start: 8192, size: 256 },
        ] } };
        const { trace } = model({}, device);
        expect(trace().subsections?.map(child => [child.section, child.description])).toEqual([
            ['Buffer MTB', '4096 / 128 / 2'], ['Buffer ETF', '8192 / 256 / 2'],
        ]);
        expect(device.trace?.tracebuffer).toHaveLength(2);
    });

    it('retains unnamed buffers and emits no candidates for an explicit empty capability list', () => {
        expect(model().trace().subsections?.map(child => child.section)).toEqual(['Serial Wire', 'Buffer']);
        expect(model({}, { id: 'D', trace: {} }).trace().subsections).toEqual([]);
    });

    it('independently adds, edits, switches and removes named buffer entries', () => {
        const { item, settings, trace } = model({}, { id: 'D', trace: { tracebuffer: [{ name: 'MTB' }, { name: 'ETF' }] } });
        settings.add('trace', [bufferId('MTB')]);
        settings.add('trace', [bufferId('ETF')]);
        settings.add('trace', [bufferId('MTB')]);
        settings.setParameter('trace', [bufferId('ETF')], 'clock', 9000);
        settings.setEnabled('trace', [bufferId('MTB')], false);
        expect(item.toObject()).toEqual({ trace: [
            { 'trace-buffer': 'MTB', clock: 2000, mode: 'off' },
            { 'trace-buffer': 'ETF', clock: 9000, mode: 'file' },
        ] });
        settings.remove('trace', [bufferId('MTB')]);
        expect(trace().subsections?.map(child => [child.section, child.usage])).toEqual([
            ['Buffer ETF', 'used'], ['Buffer MTB', 'available'],
        ]);
        expect(item.getChild('trace')?.getChildren()).toHaveLength(1);
    });

    it('adds empty-string and null selectors once and edits them independently', () => {
        const { item, settings } = model({}, { id: 'D', trace: { tracebuffer: [{ name: '' }, {}] } });
        settings.add('trace', [bufferId('')]);
        settings.add('trace', [bufferId('')]);
        expect(item.getChild('trace')?.getChildren()).toHaveLength(1);

        settings.add('trace', [bufferId(null)]);
        settings.add('trace', [bufferId(null)]);
        const entries = item.getChild('trace')!.getChildren();
        expect(entries).toHaveLength(2);
        expect(entries.map(entry => entry.getChild('trace-buffer')?.getText())).toEqual(['', undefined]);

        settings.setParameter('trace', [bufferId('')], 'clock', 3000);
        settings.setParameter('trace', [bufferId(null)], 'clock', 4000);
        expect(entries.map(entry => entry.getValue('clock'))).toEqual(['3000', '4000']);

        settings.remove('trace', [bufferId('')]);
        expect(item.getChild('trace')?.getChildren()).toEqual([entries[1]]);
    });

    it('reconstructs distinct empty-string and null selectors when their capabilities disappear', () => {
        const { item, settings, trace } = model({ trace: [
            { 'trace-buffer': '', mode: 'file', custom: 'empty' },
            { 'trace-buffer': null, mode: 'file', custom: 'null' },
        ] }, { id: 'D', trace: { tracebuffer: [] } });

        expect(trace().subsections?.map(child => [child.id, child.usage, child.condition])).toEqual([
            [bufferId(''), 'used', false], [bufferId(null), 'used', false],
        ]);

        settings.setParameter('trace', [bufferId('')], 'clock', 5000);
        const entries = item.getChild('trace')!.getChildren();
        expect(entries[0].getChild('trace-buffer')?.getText()).toBe('');
        expect(entries[0].getValue('clock')).toBe('5000');
        expect(entries[1].getValue('clock')).toBeUndefined();

        settings.remove('trace', [bufferId('')]);
        expect(item.toObject()).toEqual({ trace: [{ 'trace-buffer': null, mode: 'file', custom: 'null' }] });
    });

    it('reevaluates unsaved protocol edits while retaining, disabling and removing unsupported sinks', () => {
        const { settings, debuggerWrap, trace, item } = model();
        settings.add('trace', ['swo-uart']);
        debuggerWrap.protocol = 'jtag';
        const source = trace().subsections?.find(child => child.section === 'Serial Wire');
        expect(source).toMatchObject({ usage: 'used', select: true, condition: false, warning: 'SWD and device support are required.' });
        settings.setEnabled('trace', ['swo-uart'], false);
        settings.setEnabled('trace', ['swo-uart'], true);
        expect(debuggerWrap.getSection(['trace', 'swo-uart'])?.getValue('mode')).toBe('off');
        settings.remove('trace', ['swo-uart']);
        settings.add('trace', ['swo-uart']);
        expect(item.toObject()).toEqual({ protocol: 'jtag' });
        debuggerWrap.protocol = 'swd';
        expect(trace().subsections?.find(child => child.section === 'Serial Wire')?.warning).toBeUndefined();
    });

    it('reconstructs configured named buffers absent from capabilities after reopening', () => {
        const data = { trace: [{ 'trace-buffer': 'Missing', mode: 'file', custom: 123 }, { 'trace-buffer': null, mode: 'off' }] };
        const { settings, trace, item } = model(data, { id: 'D', trace: { tracebuffer: [{ name: 'MTB' }] } });
        expect(trace().subsections?.map(child => [child.section, child.usage, child.condition])).toEqual([
            ['Buffer Missing', 'used', false], ['Buffer', 'used', false], ['Buffer MTB', 'available', undefined],
        ]);
        settings.setParameter('trace', [bufferId('Missing')], 'clock', 5000);
        expect(item.getChild('trace')?.getChildren()[0].toObject()).toEqual({ 'trace-buffer': 'Missing', mode: 'file', custom: 123, clock: 5000 });
        settings.remove('trace', [bufferId(null)]);
        expect(item.getChild('trace')?.getChildren()).toHaveLength(1);
    });

    it('fills configured nested defaults in storage units without mutating explicit values or creating candidates', () => {
        const actual = { protocol: '', custom: { enabled: false, count: 0, marker: null }, trace: [{ 'trace-buffer': 'MTB', mode: 'off' }] };
        const resolved = expandAdapterSections(definitions, { config: actual, device: templateDevice({ id: 'D', trace: { tracebuffer: [{ name: 'MTB' }] } }) });
        const effective = effectiveDebugConfiguration(resolved, actual);
        expect(effective).toEqual({ ...actual, trace: [{ ...actual.trace[0], clock: 2000 }] });
        expect(actual.trace[0]).not.toHaveProperty('clock');
        expect(effectiveDebugConfiguration(definitions, {})).toEqual({ protocol: 'swd' });
    });

    it.each([{ first: ['A'] }, { first: '${{ "A" }}' }])('limits defaults to entries matching selector $first', ({ first }) => {
        const sections: UISection[] = [{
            section: 'Trace', 'yml-node': { name: 'trace', kind: 'sequence' }, options: [],
            subsections: [
                { section: 'A', 'yml-node': { name: 'buffer', value: first }, options: [{ name: 'Mode', type: 'string', 'yml-node': 'mode', default: 'first' }] },
                { section: 'B', 'yml-node': { name: 'buffer', value: ['B'] }, options: [{ name: 'Mode', type: 'string', 'yml-node': 'mode', default: 'second' }] },
            ],
        }, { section: '${{ config.trace[1].mode }}', options: [] }];
        const config = { trace: [{ buffer: 'A' }, { buffer: 'B' }] };
        expect(expandAdapterSections(sections, { config, device: templateDevice() })[1].section).toBe('second');
    });

    it('keeps a shared key active if any binding is visible and evaluates conditions against stored rows', () => {
        const sections: UISection[] = [{
            section: 'General', options: [
                { name: 'Hidden flag', 'yml-node': 'flag', type: 'number', condition: false },
                { name: 'Hidden rate', 'yml-node': 'rate', type: 'number', condition: false },
            ],
        }, {
            section: 'Rate', options: [
                { name: 'Rate', 'yml-node': 'rate', type: 'number', condition: '${{ entry.flag === 1 }}' },
                { name: 'Flag', 'yml-node': 'flag', type: 'number', condition: false },
            ],
        }];
        const actual = { flag: '0x01', rate: '0x10', custom: false };
        const resolved = expandAdapterSections(sections, { config: actual, device: templateDevice() });
        expect(effectiveDebugConfiguration(resolved, actual)).toEqual({ rate: 16, custom: false });
        expect(actual).toEqual({ flag: '0x01', rate: '0x10', custom: false });
    });

    it('uses nested IDs for defaults while retaining root grouping and explicit YAML bindings', () => {
        const sections: UISection[] = [{
            id: 'root', section: 'Root',
            options: [{ name: 'Root count', 'yml-node': 'root-count', type: 'number', default: 1 }],
            subsections: [{
                section: 'Fixed', 'yml-node': 'fixed', options: [], subsections: [{
                    id: 'child', section: 'Child',
                    options: [{ name: 'Count', 'yml-node': 'count', type: 'number', default: 2, scale: 1000 }],
                }, {
                    id: 'display-id', section: 'Explicit', 'yml-node': 'explicit',
                    options: [{ name: 'Count', 'yml-node': 'count', type: 'number', default: 3 }],
                }, {
                    id: 'missing', section: 'Missing',
                    options: [{ name: 'Count', 'yml-node': 'count', type: 'number', default: 4 }],
                }],
            }],
        }];
        const actual = { fixed: { child: {}, explicit: {} } };

        expect(effectiveDebugConfiguration(sections, actual)).toEqual({
            'root-count': 1, fixed: { child: { count: 2000 }, explicit: { count: 3 } },
        });
        expect(actual).toEqual({ fixed: { child: {}, explicit: {} } });
    });

    it('evaluates Add conditions against defaults in an ID-only nested section', () => {
        const sections: UISection[] = [{
            section: 'Fixed', 'yml-node': 'fixed', options: [], subsections: [{
                id: 'child', section: 'Child',
                options: [{ name: 'Count', 'yml-node': 'count', type: 'number', default: 2 }],
            }],
        }, {
            section: 'Choices', 'yml-node': 'choices', options: [], subsections: [{
                section: 'Candidate', 'yml-node': 'candidate', usage: 'available', options: [],
                condition: '${{ config.fixed.child.count === 2 }}',
            }],
        }];
        const item = new CTreeItem('debugger');
        item.fromObject({ fixed: { child: {} } });
        const wrap = new DebuggerWrap(item);
        const settings = new DebugAdapterSections(sections, () => wrap, () => wrap);

        expect(settings.sections[1].subsections).toMatchObject([
            { section: 'Candidate', usage: 'available', condition: true },
        ]);
        expect(item.toObject()).toEqual({ fixed: { child: {} } });
    });

    it.each([
        { binding: '${{ config.transport }}', id: undefined },
        { binding: { name: '${{ config.transport }}' }, id: undefined },
        { binding: undefined, id: '${{ config.transport }}' },
    ])('resolves default storage before conditions and text for binding $binding and ID $id', ({ binding, id }) => {
        const sections: UISection[] = [{
            section: 'Choices', 'yml-node': 'choices', options: [], subsections: [{
                section: 'Candidate', 'yml-node': 'candidate', usage: 'available', options: [],
                condition: '${{ config.tcp.port === 3333 }}',
            }],
        }, {
            section: 'Interface',
            options: [{ name: 'Transport', 'yml-node': 'transport', type: 'string', default: 'tcp' }],
            subsections: [{
                section: 'Transport', id, 'yml-node': binding,
                description: 'Port ${{ config.tcp.port.toFixed(0) }}',
                condition: '${{ config.tcp.port === 3333 }}',
                options: [{ name: 'Port', 'yml-node': 'port', type: 'number', default: 3333 }],
            }, {
                section: 'Optional', 'yml-node': 'missing-${{ config.transport }}', select: false,
                options: [{ name: 'Port', 'yml-node': 'port', type: 'number', default: 4444 }],
            }],
        }];
        const item = new CTreeItem('debugger');
        item.fromObject({ tcp: {} });
        const wrap = new DebuggerWrap(item);
        const settings = new DebugAdapterSections(sections, () => wrap, () => wrap);

        expect(settings.sections[0].subsections).toMatchObject([{ section: 'Candidate', condition: true }]);
        expect(settings.sections[1].subsections?.[0]).toMatchObject({ description: 'Port 3333', condition: true });
        expect(settings.sections[1].subsections?.[1].select).toBe(false);
        expect(item.toObject()).toEqual({ tcp: {} });

        wrap.setSectionParameter(['tcp'], 'port', 4444);

        expect(settings.sections[0].subsections).toEqual([]);
        expect(settings.sections[1].subsections?.[0]).toMatchObject({ description: 'Port 4444', condition: false });
        expect(item.toObject()).toEqual({ tcp: { port: 4444 } });
    });

    it('fills defaults through projected marker names without evaluating display expressions first', () => {
        const sections: UISection[] = [{
            section: 'Trace', 'yml-node': { name: 'trace', kind: 'sequence' }, options: [], subsections: [{
                section: 'Buffer ${{ device.trace.tracebuffer.name }}', usage: 'available',
                description: '${{ config.trace[1].clock.toFixed(0) }}',
                condition: '${{ config.trace[1].clock === 2000 }}',
                'yml-node': { name: 'buffer-${{ device.trace.tracebuffer.name }}', value: '${{ device.trace.tracebuffer.name }}' },
                options: [{ name: 'Clock', 'yml-node': 'clock', type: 'number', default: 2, scale: 1000 }],
            }],
        }];
        const item = new CTreeItem('debugger');
        item.fromObject({ trace: [{ 'buffer-A': 'A', clock: 0 }, { 'buffer-B': 'B' }] });
        const wrap = new DebuggerWrap(item);
        const settings = new DebugAdapterSections(sections, () => wrap, () => wrap, {
            id: 'D', trace: { tracebuffer: [{ name: 'A' }, { name: 'B' }, { name: 'Missing' }] },
        });

        expect(settings.sections[0].subsections).toMatchObject([
            { section: 'Buffer A', description: '2000', condition: true, usage: 'used' },
            { section: 'Buffer B', description: '2000', condition: true, usage: 'used' },
            { section: 'Buffer Missing', description: '2000', condition: true, usage: 'available' },
        ]);
        expect(item.toObject()).toEqual({ trace: [{ 'buffer-A': 'A', clock: 0 }, { 'buffer-B': 'B' }] });
    });

    it('exposes complete nested config and device fields to conditions without permitting mutations', () => {
        const context = { config: { custom: { enabled: false }, trace: [{ 'trace-buffer': 'MTB' }] }, device: templateDevice({ id: 'D', family: 'Family' }) };
        const sections: UISection[] = [{ section: 'Custom', options: [], condition: '${{ config.custom.enabled === false && config.trace.length === 1 && device.family === "Family" }}' }];
        expect(expandAdapterSections(sections, context)[0].condition).toBe(true);
        const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        expect(expandAdapterSections([{ ...sections[0], condition: '${{ config.custom.enabled = true }}' }], context))
            .toMatchObject([{ section: 'Custom', condition: false }]);
        expect(context.config.custom.enabled).toBe(false);
        expect(diagnostic).toHaveBeenCalled();
        diagnostic.mockRestore();
    });

    it.each(['string', 'file'] as const)('retains configured sections and children when a cleared %s field makes a condition throw', type => {
        const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const item = new CTreeItem('debugger');
        item.fromObject({ args: 'initial', child: { retained: true } });
        const wrap = new DebuggerWrap(item);
        const settings = new DebugAdapterSections([{
            section: 'Arguments', condition: '${{ config.args.length > 0 }}',
            options: [{ name: 'Arguments', 'yml-node': 'args', type }],
            subsections: [{ section: 'Child', 'yml-node': 'child', options: [] }],
        }, {
            section: 'Other', options: [],
        }], () => wrap, () => wrap);

        settings.setParameter('arguments', [], 'args', '');

        expect(settings.sections).toMatchObject([
            { section: 'Arguments', condition: false, subsections: [{ section: 'Child', condition: false }] },
            { section: 'Other' },
        ]);
        expect(item.toObject()).toEqual({ args: null, child: { retained: true } });
        expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('config.args.length'), expect.any(Error));
        diagnostic.mockRestore();
    });

    it('uses empty text for failed display expressions and continues rendering siblings and children', () => {
        const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const context = { config: { args: null }, device: templateDevice() };
        const sections: UISection[] = [{
            id: 'arguments', section: '${{ config.args.length }}',
            description: 'Before ${{ config.args.length }} after ${{ 2 + 2 }}',
            warning: '${{ config.args.length }}', options: [],
            subsections: [{ section: 'Child', options: [] }],
        }, {
            section: 'Other', options: [],
        }];

        expect(expandAdapterSections(sections, context)).toMatchObject([
            { id: 'arguments', section: '', description: 'Before  after 4', warning: undefined, subsections: [{ section: 'Child' }] },
            { section: 'Other' },
        ]);
        expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('config.args.length'), expect.any(Error));
        expect(context.config).toEqual({ args: null });
        diagnostic.mockRestore();
    });

    it('uses the default warning when a condition message expression fails', () => {
        const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const sections: UISection[] = [{
            section: 'Arguments', options: [], condition: false,
            'condition-message': '${{ config.args.length }}',
        }];

        expect(expandAdapterSections(sections, { config: { args: null }, device: templateDevice() }))
            .toMatchObject([{ section: 'Arguments', condition: false,
                warning: 'This section is not supported by the current device or debugger configuration.' }]);
        expect(diagnostic).toHaveBeenCalled();
        diagnostic.mockRestore();
    });

    it.each([
        { binding: '${{ config.args.trim() }}', id: 'target' },
        { binding: 'prefix-${{ config.args.trim() }}', id: 'target' },
        { binding: { name: '${{ config.args.trim() }}' }, id: 'target' },
        { binding: { name: 'entry', value: '${{ config.args.trim() }}' }, id: 'target' },
        { binding: undefined, id: '${{ config.args.trim() }}' },
    ])('retains failed storage binding $binding and ID $id as a read-only subtree', ({ binding, id }) => {
        const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const item = new CTreeItem('debugger');
        const actual = { args: null, parent: { rate: 123, child: { value: 'retained' } } };
        item.fromObject(actual);
        const wrap = new DebuggerWrap(item);
        const ensureDebugger = jest.fn(() => wrap);
        const settings = new DebugAdapterSections([{
            section: 'Parent', 'yml-node': 'parent', options: [], subsections: [{
                section: 'Target', id, 'yml-node': binding, select: true, usage: 'available', condition: false,
                options: [{ name: 'Rate', 'yml-node': 'rate', type: 'number', default: 7 }],
                subsections: [{
                    section: 'Child', 'yml-node': 'child', select: true,
                    options: [{ name: 'Value', 'yml-node': 'value', type: 'string', default: 'default' }],
                }],
            }],
        }], () => wrap, ensureDebugger);
        const target = settings.sections[0].subsections![0];
        const path = [target.id ?? target.section!];

        expect(target).toMatchObject({
            section: 'Target', readOnly: true, usage: undefined, warning: expect.stringContaining('read-only'),
            subsections: [{ section: 'Child', readOnly: true }],
        });
        settings.setParameter('parent', path, 'rate', 999);
        settings.setParameter('parent', [...path, 'child'], 'value', 'changed');
        settings.setEnabled('parent', path, true);
        settings.setEnabled('parent', path, false);
        settings.add('parent', path);
        settings.remove('parent', path);

        expect(ensureDebugger).not.toHaveBeenCalled();
        expect(item.toObject()).toEqual(actual);
        expect(diagnostic).toHaveBeenCalled();
        diagnostic.mockRestore();
    });

    it('skips unresolved child defaults when enabling a parent and restores editing when its binding resolves', () => {
        const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const item = new CTreeItem('debugger');
        item.fromObject({ args: null });
        const wrap = new DebuggerWrap(item);
        const settings = new DebugAdapterSections([{
            section: 'Parent', 'yml-node': 'parent', select: false, options: [], subsections: [{
                section: 'Target', id: 'target', 'yml-node': '${{ config.args.trim() }}', select: true,
                options: [{ name: 'Rate', 'yml-node': 'rate', type: 'number', default: 7 }],
            }],
        }], () => wrap, () => wrap);

        settings.setEnabled('parent', [], true);
        expect(item.toObject()).toEqual({ args: null, parent: {} });
        expect(settings.sections[0].subsections?.[0].readOnly).toBe(true);

        item.getChild('args')!.fromObject('resolved');
        expect(settings.sections[0].subsections?.[0].readOnly).toBeUndefined();
        settings.setEnabled('parent', ['target'], true);
        settings.setParameter('parent', ['target'], 'rate', 9);

        expect(item.toObject()).toEqual({ args: 'resolved', parent: { resolved: { rate: 9 } } });
        diagnostic.mockRestore();
    });

    it('recovers from expression syntax errors while rejecting invalid storage and presentation types', () => {
        const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const bad: UISection[] = [
            { section: 'Bad', options: [], condition: '${{ broken( }}' },
            { section: 'Unclosed ${{ device.id', options: [] },
            { section: '${{ 123 }}', options: [] },
            { section: 'Bad binding', 'yml-node': { name: '${{ 123 }}' }, options: [] },
        ];
        expect(expandAdapterSections(bad, { config: {}, device: templateDevice() }))
            .toMatchObject([{ section: 'Bad', condition: false }, { section: '' }]);
        const duplicate: UISection = { section: 'Buffer', 'yml-node': { name: 'buffer', value: 'MTB' }, options: [] };
        expect(expandAdapterSections([duplicate, duplicate], { config: {}, device: templateDevice() })).toEqual([]);
        expect(diagnostic).toHaveBeenCalled();
        diagnostic.mockRestore();
    });

    it('uses the first projected record for each selector and edits one entry per buffer', () => {
        const { item, settings, trace } = model({}, { id: 'D', trace: { tracebuffer: [
            { name: 'MTB', start: 16 }, { name: 'MTB', start: 32 }, { name: 'ETF', start: 64 },
        ] } });
        expect(trace().subsections?.map(section => section.description)).toEqual(['16 /  / 3', '64 /  / 3']);

        settings.add('trace', [bufferId('MTB')]);
        settings.setParameter('trace', [bufferId('MTB')], 'clock', 9000);
        expect(item.toObject()).toEqual({ trace: [{ 'trace-buffer': 'MTB', mode: 'file', clock: 9000 }] });
    });

    it('expands an array expression once per normalized selector in source order', () => {
        const sections = expandAdapterSections([{
            section: 'Buffer', options: [],
            'yml-node': { name: 'buffer', optional: true, value: '${{ ["A", "A", null, "", 0, "0", "B"] }}' },
        }], { config: {}, device: templateDevice() });
        expect(sections.map(section => section.id)).toEqual(['A', null, 0, '0', 'B'].map(value => JSON.stringify(['buffer', value])));
    });

    it('supports literal scalar and sequence selectors and matches null markers exactly', () => {
        const sections: UISection[] = [{ section: 'Root', 'yml-node': { name: 'trace', kind: 'sequence' }, options: [], subsections: [{
            section: 'Choice', 'yml-node': { name: 'buffer', value: [null, 'MTB', 0, false] }, usage: 'available', options: [],
        }] }];
        const item = new CTreeItem('debugger');
        item.fromObject({ trace: [{ buffer: 'MTB', retained: true }, { buffer: null }] });
        const wrap = new DebuggerWrap(item);
        const expanded = expandAdapterSections(sections, { config: {}, device: templateDevice() }, wrap);
        const choices = expanded[0].subsections!;
        expect(wrap.getSection(sectionStoragePath([expanded[0], choices[0]]))?.object).toEqual({ buffer: null });
        expect(choices).toHaveLength(4);
    });

    it('enables unnamed processor defaults without writing a marker and restores edits after reopening', () => {
        const { settings, item } = processorModel();
        expect(settings.sections[0].subsections).toMatchObject([{ section: '', collapsible: false }]);
        expect(item.toObject()).toEqual({});

        settings.setEnabled('telnet', [], true);
        expect(item.toObject()).toEqual({ telnet: [{ mode: 'monitor' }] });
        const id = settings.sections[0].subsections![0].id!;
        settings.setParameter('telnet', [id], 'mode', 'console');
        const reopened = processorModel(item.toObject() as object);
        expect(reopened.settings.sections[0].subsections![0].id).toBe(id);
        reopened.settings.setParameter('telnet', [id], 'mode', 'file');
        expect(reopened.item.toObject()).toEqual({ telnet: [{ mode: 'file' }] });
    });

    it.each([{}, { pname: null }, { pname: '' }])('edits only the unnamed entry for saved marker %j', marker => {
        const { settings, item } = processorModel({ telnet: [
            { ...marker, mode: 'console', custom: 'retained' }, { pname: 'Core0', mode: 'file' },
        ] });
        const children = settings.sections[0].subsections!;
        const storedMarker = 'pname' in marker ? { pname: marker.pname || null } : {};
        expect(children).toHaveLength(2);
        settings.setParameter('telnet', [children[0].id!], 'mode', 'off');
        expect(item.toObject()).toEqual({ telnet: [
            { ...storedMarker, mode: 'off', custom: 'retained' }, { pname: 'Core0', mode: 'file' },
        ] });
        expect(effectiveDebugConfiguration(settings.sections, { telnet: [{ ...marker }] }))
            .toEqual({ telnet: [{ ...marker, mode: 'monitor' }] });
    });

    it('initializes each selected processor and edits named entries independently', () => {
        const { settings, item } = processorModel({}, ['Core0', 'Core1']);
        settings.setEnabled('telnet', [], true);
        expect(item.toObject()).toEqual({ telnet: [
            { pname: 'Core0', mode: 'monitor' }, { pname: 'Core1', mode: 'monitor' },
        ] });
        settings.setParameter('telnet', [settings.sections[0].subsections![1].id!], 'mode', 'file');
        expect(item.toObject()).toEqual({ telnet: [
            { pname: 'Core0', mode: 'monitor' }, { pname: 'Core1', mode: 'file' },
        ] });
        expect(processorModel({}, ['Core1']).settings.sections[0].subsections?.map(child => child.section)).toEqual(['Core1']);
    });

    it('preserves unknown non-map entries when selecting an unnamed processor', () => {
        const { settings, item } = processorModel({ telnet: ['unknown', ['custom'], { mode: 'console' }] });
        settings.setParameter('telnet', [settings.sections[0].subsections![0].id!], 'mode', 'off');
        expect(item.toObject()).toEqual({ telnet: ['unknown', ['custom'], { mode: 'off' }] });
    });

    it('preserves a marked legacy map when editing another processor', () => {
        const original = { pname: 'Core0', mode: 'console', custom: 23 };
        const { settings, item } = processorModel({ telnet: original }, ['Core1']);
        const id = settings.sections[0].subsections![0].id!;
        settings.setParameter('telnet', [id], 'mode', 'file');
        expect(item.toObject()).toEqual({ telnet: [original, { pname: 'Core1', mode: 'file' }] });
    });

    it('migrates legacy shared maps on editing while retaining fields and comments', () => {
        const { settings, item } = processorModel({ telnet: { mode: 'console', custom: 23 } }, ['Core0', 'Core1']);
        item.getChild('telnet')!.getChild('custom')!.setProperty('comments', { comment: ' Keep' });
        const id = settings.sections[0].subsections![1].id!;
        settings.setParameter('telnet', [id], 'mode', 'file');
        expect(item.toObject()).toEqual({ telnet: [
            { pname: 'Core0', mode: 'console', custom: 23 }, { pname: 'Core1', mode: 'file', custom: 23 },
        ] });
        for (const entry of item.getChild('telnet')!.getChildren()) {
            expect(entry.getChild('custom')!.getProperty('comments')).toEqual({ comment: ' Keep' });
        }
    });

    it('normalizes optional null and empty selectors to the same identity and rejects conflicting entries', () => {
        const context = { config: {}, device: templateDevice() };
        const child: UISection = { section: null, 'yml-node': { name: 'pname', value: null, optional: true }, options: [] };
        const empty: UISection = { ...child, 'yml-node': { name: 'pname', value: '', optional: true } };
        expect(expandAdapterSections([child], context)[0].id).toBe(expandAdapterSections([empty], context)[0].id);
        const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        expect(expandAdapterSections([child, empty], context)).toEqual([]);
        expect(diagnostic).toHaveBeenCalled();
        diagnostic.mockRestore();
    });
});
