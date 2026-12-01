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

import { PreviewSession } from './preview-session';
import { settingsFields, settingsSections, type SettingsActionRequest } from '../manage-solution/settings-contract';

/** A UI-only adapter intentionally omits the runtime debugger template. */
const source = `debug-adapters:
  - name: Preview
    user-interface:
      - section: General
        options:
          - name: Speed
            yml-node: clock
            type: number
            scale: 1000
            default: 10
            range: [1, 100]
          - name: Protocol
            yml-node: protocol
            type: enum
            values: [swd, jtag]
            default: swd
          - name: Script
            yml-node: script
            type: file
      - section: Telnet
        yml-node: { name: telnet, kind: sequence }
        select: false
        options: []
        subsections:
          - section: \${{ processors.name }}
            collapsible: false
            yml-node: { name: pname, value: '\${{ processors.name }}', optional: true }
            options:
              - name: Mode
                yml-node: mode
                type: string
                default: monitor
`;

/** Builds a valid request from the latest snapshot without exposing storage paths. */
function request(session: PreviewSession, actionId: string, value?: string | number | boolean): SettingsActionRequest {
    const snapshot = session.state().snapshot!;
    return { contextId: snapshot.contextId, revision: snapshot.revision, requestId: 'test', actionId, value };
}

describe('debug adapter authoring session', () => {
    let session: PreviewSession;

    beforeEach(() => {
        session = new PreviewSession('untitled:debug-adapters.yml');
        session.update(source, true);
    });

    it('normalizes UI-only unsaved definitions and keeps control changes in detached YAML', () => {
        const state = session.state();
        expect(state.error).toBeUndefined();
        expect(state.adapters).toEqual(['Preview']);
        const fields = settingsFields(state.snapshot!.sections);
        expect(fields.find(field => field.label === 'Protocol')).toMatchObject({ choices: [
            { label: 'swd', value: 'swd' }, { label: 'jtag', value: 'jtag' },
        ] });
        expect(fields.find(field => field.type === 'file')).toMatchObject({
            browseAction: expect.any(String), openAction: undefined,
        });
        const speed = fields.find(field => field.label === 'Speed')!;
        expect(session.act(request(session, speed.editAction!, 20))?.status).toBe('applied');
        expect(session.state().yaml).toContain('clock: 20000');
        expect(source).not.toContain('clock: 20000');
        session.reset();
        expect(settingsFields(session.state().snapshot!.sections).find(field => field.label === 'Speed')?.value).toBe(10);
        expect(session.state().yaml).not.toContain('clock:');
    });

    it('loads the legacy Standard I/O flags and creates a field for each processor', () => {
        session.update(`debug-adapters:
  - name: Preview
    user-interface:
      - section: Standard I/O
        yml-node: stdio
        select: on
        pname-options:
        options:
          - { name: Port, type: number, yml-node: port, default: 1234 }
`, true);
        session.selectDevice({ id: 'Dual', processors: [
            { name: 'Core0', core: 'Cortex-M33' }, { name: 'Core1', core: 'Cortex-M0' },
        ] });

        const [section] = session.state().snapshot!.sections;
        expect(section).toMatchObject({ label: 'Standard I/O', selected: false });
        expect(session.act(request(session, section.toggleAction!, true))?.status).toBe('applied');
        expect(JSON.parse(session.state().context).config.stdio).toEqual([
            { pname: 'Core0', port: 1234 }, { pname: 'Core1', port: 1234 },
        ]);
    });

    it('exposes each selected adapter’s registry defaults to preview inspection and UI expressions', () => {
        const registry = `debug-adapters:
  - name: A
    defaults:
      transport: { port: 3333, flags: [false, 0, null] }
    user-interface:
      - section: Port \${{ config.defaults.transport.port }}
        yml-node: { name: channels, kind: sequence }
        options:
          - name: Port
            type: number
            yml-node: port
            default: \${{ config.defaults.transport.port }}
            condition: \${{ config.defaults.transport.port > 0 }}
  - name: B
    user-interface: []
`;
        session.update(registry, true);
        const context = JSON.parse(session.state().context);
        expect(context).not.toHaveProperty('defaults');
        expect(context.config).toEqual({
            name: 'A', defaults: { transport: { port: 3333, flags: [false, 0, null] } },
        });
        expect(session.state().snapshot?.sections[0].label).toBe('Port 3333');
        session.act(request(session, session.state().snapshot!.sections[0].appendAction!));
        expect(session.state().yaml).toContain('port: 3333');
        expect(session.state().yaml).not.toContain('transport');
        session.selectAdapter('B');
        expect(JSON.parse(session.state().context).config.defaults).toEqual({});
        session.selectAdapter('A');
        session.update(registry.replace('3333', '4444'), true);
        expect(JSON.parse(session.state().context).config.defaults.transport.port).toBe(4444);
        expect(session.state().snapshot?.sections[0].label).toBe('Port 4444');
    });

    it('reevaluates a quoted YAML range when the device context changes', () => {
        session.update(`debug-adapters:
  - name: Clock
    user-interface:
      - section: Debug
        options:
          - name: Clock
            yml-node: clock
            type: number
            range: [1000, "\${{ Math.min(10000, device.debugconfig?.jtagmaxclock ?? 10000) }}"]
`, true);
        /** Reads the current clock control after the device context changes. */
        const clock = () => settingsFields(session.state().snapshot!.sections)[0];
        expect(session.state().error).toBeUndefined();
        expect(clock()).toMatchObject({ type: 'number', min: 1000, max: 10000 });
        session.editDeviceContext('{"debugconfig":{"jtagmaxclock":4000}}');
        expect(clock()).toMatchObject({ min: 1000, max: 4000 });
        session.act(request(session, clock().editAction!, 5000));
        expect(session.state().yaml).toContain('clock: 4000');
    });

    it('narrows discrete clock choices and preserves a configured clock outside the new range', () => {
        session.update(source.replace('values: [swd, jtag]', `values: [auto, 1000, { name: Fast, value: 4000 }]
            range: [1000, '\${{ config.clock }}']`), true);
        /** Reads the latest choices after a limit or selection changes. */
        const fields = () => settingsFields(session.state().snapshot!.sections);
        const mode = fields()[1].editAction!;
        expect(session.act(request(session, mode, '4000'))?.status).toBe('applied');
        expect(session.state().yaml).toContain('protocol: 4000');
        session.act(request(session, fields()[0].editAction!, 1));
        expect(fields()[1]).toMatchObject({
            value: '4000', warning: 'Value outside the allowed range: 4000',
            choices: [{ value: 'auto' }, { value: '1000' }],
        });
        expect(session.act(request(session, mode, '4000'))?.status).toBe('rejected');
        expect(session.state().yaml).toContain('protocol: 4000');
        expect(session.act(request(session, mode, '1000'))?.status).toBe('applied');
        expect(fields()[1].warning).toBeUndefined();
    });

    it('shows file actions using production visibility and cancels them without changing preview values', () => {
        let file = settingsFields(session.state().snapshot!.sections).find(field => field.type === 'file')!;
        const initialYaml = session.state().yaml;

        expect(session.act(request(session, file.browseAction!))?.status).toBe('cancelled');
        expect(session.state().yaml).toBe(initialYaml);
        file = settingsFields(session.state().snapshot!.sections).find(field => field.type === 'file')!;
        expect(session.act(request(session, file.editAction!, 'script.ini'))?.status).toBe('applied');
        file = settingsFields(session.state().snapshot!.sections).find(field => field.type === 'file')!;
        expect(file.openAction).toEqual(expect.any(String));
        const editedYaml = session.state().yaml;

        expect(session.act(request(session, file.openAction!))?.status).toBe('cancelled');
        expect(session.state().yaml).toBe(editedYaml);
        file = settingsFields(session.state().snapshot!.sections).find(field => field.type === 'file')!;
        expect(session.act(request(session, file.editAction!, ''))?.status).toBe('applied');
        file = settingsFields(session.state().snapshot!.sections).find(field => field.type === 'file')!;
        expect(file.browseAction).toEqual(expect.any(String));
        expect(file.openAction).toBeUndefined();
    });

    it.each([true, false, undefined])('appends and removes channels with collapsible set to %s', collapsible => {
        const collapsibleLine = collapsible === undefined ? '' : `\n                collapsible: ${collapsible}`;
        session.update(`${source}      - section: RTT
        yml-node: { name: rtt, kind: sequence }
        options: []
        subsections:
          - section: \${{ processors.name }}
            yml-node: { name: pname, value: '\${{ processors.name }}', optional: true }
            options: []
            subsections:
              - section: Channel
                yml-node: { name: channel, kind: sequence }${collapsibleLine}
                options:
                  - name: Number
                    yml-node: number
                    type: number
                    default: \${{ Math.max(-1, ...siblings.map(ch => Number(ch.number ?? -1))) + 1 }}
`, true);

        /** Locates the Channel section in the latest preview snapshot. */
        const channel = () => settingsSections(session.state().snapshot!.sections).find(section => section.label === 'Channel')!;
        expect(channel()).toMatchObject({ children: [], fields: [], appendAction: expect.any(String), collapsible: false });
        const append = request(session, channel().appendAction!);
        expect(session.act(append)?.status).toBe('applied');
        expect(session.act(append)?.status).toBe('applied');
        const [first, second] = channel().children;
        expect([first.fields[0].value, second.fields[0].value]).toEqual([0, 1]);
        expect([first.collapsible, second.collapsible]).toEqual([collapsible ?? true, collapsible ?? true]);
        expect(session.act(request(session, second.fields[0].editAction!, 3))?.status).toBe('applied');
        expect(session.state().yaml).toContain('channel:\n        - number: 0\n        - number: 3');
        expect(session.act(request(session, first.removeAction!))?.status).toBe('applied');
        expect(channel().children.map(entry => [entry.id, entry.fields[0].value])).toEqual([[second.id, 3]]);
        expect(session.act(append)?.status).toBe('applied');
        expect(channel().children.map(entry => entry.fields[0].value)).toEqual([3, 4]);
        const third = channel().children[1];
        expect(session.act(request(session, third.fields[0].editAction!, ''))?.status).toBe('applied');
        expect(session.act(append)?.status).toBe('applied');
        expect(session.state().yaml).toContain('- number: 4');
        expect(session.act(request(session, channel().children[2].removeAction!))?.status).toBe('applied');
        expect(session.act(request(session, third.removeAction!))?.status).toBe('applied');
        expect(session.act(request(session, second.removeAction!))?.status).toBe('applied');
        expect(channel()).toMatchObject({ children: [], appendAction: append.actionId });
        expect(session.state().yaml).not.toContain('channel:');
    });

    it('evaluates option rules independently per row and retires hidden field actions', () => {
        session.update(`debug-adapters:
  - name: Preview
    user-interface:
      - section: Channels
        yml-node: { name: channel, kind: sequence }
        options:
          - { name: Mode, type: enum, yml-node: mode, values: [file, server], default: file }
          - name: Port
            type: number
            yml-node: port
            default: 3333
            condition: \${{ entry.mode === 'server' }}
            validation: \${{ value > 0 && siblings.filter(ch => ch.port === value).length === 1 }}
            validation-message: Enter a unique port.
      - section: 'Active ports: \${{ (config.channel ?? []).filter(ch => ch.port != null).length }}'
        options: []
`, true);
        /** Reads the latest controls after each host refresh. */
        const channels = () => session.state().snapshot!.sections[0];
        /** Reads both the inspected config and a registry expression evaluated against it. */
        const expectActiveChannels = (rows: { mode: string; port?: number }[]) => {
            expect(JSON.parse(session.state().context).config.channel).toEqual(rows);
            const ports = rows.filter(row => row.port !== undefined);
            expect(session.state().snapshot!.sections[1].label).toBe(`Active ports: ${ports.length}`);
        };
        const append = channels().appendAction!;
        session.act(request(session, append));
        session.act(request(session, append));
        expect(session.state().yaml).not.toContain('port:');
        expectActiveChannels([{ mode: 'file' }, { mode: 'file' }]);
        const mode = channels().children[0].fields[0].editAction!;
        session.act(request(session, mode, 'server'));
        const port = channels().children[0].fields[1];
        expectActiveChannels([{ mode: 'server', port: 3333 }, { mode: 'file' }]);
        expect(session.state().yaml).not.toContain('port:');
        expect(port.warning).toBe('Enter a unique port.');
        expect(channels().children[1].fields).toHaveLength(1);
        const editPort = request(session, port.editAction!, '0x115C');
        session.act(editPort);
        expect(channels().children[0].fields[1].warning).toBeUndefined();
        session.act(request(session, mode, 'file'));
        expect(session.act(editPort)?.status).toBe('rejected');
        expect(session.state().yaml).not.toContain('port:');
        expectActiveChannels([{ mode: 'file' }, { mode: 'file' }]);
        session.act(request(session, mode, 'server'));
        expectActiveChannels([{ mode: 'server', port: 4444 }, { mode: 'file' }]);
        expect(session.state().yaml).toContain('port: 0x115C');
    });

    it('retains the last preview through malformed YAML and rejects actions until recovery', () => {
        const snapshot = session.state().snapshot!;
        const action = request(session, settingsFields(snapshot.sections)[0].editAction!, 20);
        session.update('debug-adapters: [', true);
        expect(session.state().error).toBeDefined();
        expect(session.state().snapshot).toBe(snapshot);
        expect(session.act(action)?.status).toBe('rejected');
        session.update(source.replace('name: Speed', 'name: Frequency'), true);
        expect(session.state().error).toBeUndefined();
        expect(session.act(action)?.status).toBe('rejected');
        expect(settingsFields(session.state().snapshot!.sections)[0].label).toBe('Frequency');
    });

    it('uses a hex default until an edit supplies a different radix and applies scaling', () => {
        session.update(source.replace('default: 10', `default: 0x0A
            validation: \${{ value === 16000 && entry.clock === 16000 && config.clock === 16000 }}`), true);
        /** Reads the field and sends edits through the current snapshot. */
        const speed = () => settingsFields(session.state().snapshot!.sections)[0];
        expect(speed().value).toBe('0x0A');
        expect(session.act(request(session, speed().editAction!, '0x10'))?.status).toBe('applied');
        expect(session.state().yaml).toContain('clock: 0x3e80');
        expect(speed().value).toBe('0x10');
        expect(speed().warning).toBeUndefined();
        expect(session.act(request(session, speed().editAction!, '0x10ZZ'))?.status).toBe('rejected');
        expect(session.state().yaml).toContain('clock: 0x3e80');
        session.act(request(session, speed().editAction!, '16'));
        expect(session.state().yaml).toContain('clock: 16000');
        expect(speed().value).toBe(16);
        session.act(request(session, speed().editAction!, ''));
        expect(session.state().yaml).not.toContain('clock:');
        expect(speed().value).toBe('0x0A');
    });

    it('preserves values across valid edits and applies production numeric normalization', () => {
        const fields = settingsFields(session.state().snapshot!.sections);
        expect(session.act(request(session, fields[0].editAction!, 200))?.status).toBe('applied');
        expect(settingsFields(session.state().snapshot!.sections)[0].value).toBe(100);
        expect(session.act(request(session, fields[1].editAction!, 'invalid'))?.status).toBe('rejected');
        session.act(request(session, fields[1].editAction!, 'jtag'));
        session.update(source.replace('section: General', 'section: Connection'), true);
        expect(session.state().yaml).toContain('protocol: jtag');
    });

    it('uses full device metadata and the selected subset of real processor records', () => {
        session.selectDevice({ id: 'Vendor::Dual', pack: 'Vendor::DFP@1.0.0', processors: [
            { name: 'cm33', core: 'Cortex-M33', attributes: { Dtz: 'TZ' } },
            { name: 'cm0', core: 'Cortex-M0' },
        ], trace: { serialwire: false, tracebuffer: [] } });
        session.selectProcessors(['cm33']);
        const context = JSON.parse(session.state().context);
        expect(context.device.processors).toHaveLength(2);
        expect(context.device.trace).toEqual({ serialwire: false, tracebuffer: [] });
        expect(context.processors).toEqual([{ name: 'cm33', core: 'Cortex-M33', attributes: { Dtz: 'TZ' } }]);
        const telnet = session.state().snapshot!.sections.find(section => section.label === 'Telnet')!;
        session.act(request(session, telnet.toggleAction!, true));
        expect(session.state().yaml).toContain('pname: cm33');
        expect(session.state().yaml).not.toContain('pname: cm0');
    });

    it('uses edited device capabilities and processors only until the next device selection', () => {
        const device = { id: 'Vendor::A', processors: [{ name: 'cm33', core: 'Cortex-M33' }], trace: { serialwire: true } };
        session.selectDevice(device);
        session.update(source.replace('section: General', 'section: ${{ device.id }}'
            + '\n        condition: ${{ device.trace.serialwire }}'), true);
        const originalContext = session.state().deviceContext;
        const speed = settingsFields(session.state().snapshot!.sections)[0];
        const oldAction = request(session, speed.editAction!, 20);

        session.editDeviceContext(`{
            "id": "Custom",
            "processors": [{ "name": "cm0", "core": "Cortex-M0" }],
            "trace": { "serialwire": false, "tracebuffer": [] }
        }`);

        expect(session.state().contextError).toBeUndefined();
        expect(session.state().device).toBe('Vendor::A');
        expect(session.state().processors).toEqual(['cm0']);
        expect(session.state().usedProcessors).toEqual(['cm0']);
        expect(session.state().context).toContain('"id": "Custom"');
        expect(session.state().context).toContain('"core": "Cortex-M0"');
        expect(session.state().snapshot!.sections[0]).toMatchObject({
            label: 'Custom', warning: 'This section is not supported by the current device or debugger configuration.',
        });
        expect(session.act(oldAction)?.status).toBe('rejected');
        session.update(source, true);
        expect(session.state().context).toContain('"id": "Custom"');
        expect(device).toEqual({ id: 'Vendor::A', processors: [{ name: 'cm33', core: 'Cortex-M33' }], trace: { serialwire: true } });

        session.selectDevice({ id: 'Vendor::B' });
        expect(session.state().deviceContext).not.toContain('Custom');
        session.selectDevice(device);
        expect(session.state().deviceContext).toBe(originalContext);
        expect(session.state().usedProcessors).toEqual(['cm33']);
        const reopened = new PreviewSession('untitled:debug-adapters.yml');
        expect(reopened.state().deviceContext).not.toContain('Custom');
    });

    it.each(['{', 'null', '[]', '{"processors": [null]}', '{"trace": {"serialwire": "false"}}'])(
        'rejects invalid device context without replacing the last valid preview (%s)', text => {
            session.selectDevice({ id: 'Vendor::A' });
            const previous = session.state();

            session.editDeviceContext(text);

            expect(session.state().contextError).toBeDefined();
            expect(session.state().deviceContext).toBe(previous.deviceContext);
            expect(session.state().snapshot).toBe(previous.snapshot);
            expect(session.state().error).toBeUndefined();
            session.editDeviceContext(previous.deviceContext);
            expect(session.state().contextError).toBeUndefined();
            session.editDeviceContext(text);
            session.selectDevice();
            expect(session.state().contextError).toBeUndefined();
        });

    it.each([undefined, ''])('omits empty pname attributes and hides unnamed labels (%s)', name => {
        session.selectDevice({ id: 'Vendor::Single', processors: [{ name, core: 'Cortex-M3' }] });
        const telnet = session.state().snapshot!.sections.find(section => section.label === 'Telnet')!;
        session.act(request(session, telnet.toggleAction!, true));
        expect(session.state().yaml).toContain('mode: monitor');
        expect(session.state().yaml).not.toContain('pname:');
        expect(settingsSections(session.state().snapshot!.sections).some(section => section.label === 'Single Core')).toBe(false);
    });

    it('keeps device configurations independent and invalidates actions when switching', () => {
        session.selectDevice({ id: 'Vendor::A' });
        const speed = settingsFields(session.state().snapshot!.sections)[0];
        const oldAction = request(session, speed.editAction!, 20);
        session.act(oldAction);
        session.selectDevice({ id: 'Vendor::B' });
        expect(session.act(oldAction)?.status).toBe('rejected');
        expect(session.state().yaml).not.toContain('clock:');
        session.selectDevice({ id: 'Vendor::A' });
        expect(session.state().yaml).toContain('clock: 20000');
    });

    it('gates expression evaluation on workspace trust', () => {
        const untrusted = new PreviewSession('untrusted');
        untrusted.update(source, false);
        expect(untrusted.state().error).toContain('Trust this workspace');
        expect(untrusted.state().snapshot).toBeUndefined();
        untrusted.update(source, true);
        expect(untrusted.state().error).toBeUndefined();
        expect(untrusted.state().snapshot?.sections).toHaveLength(2);
    });
});
