/* Run from the repository root with cjs tests/test_power_controller.js. */
const GLib = imports.gi.GLib;
imports.searchPath.unshift('applet/cinnabat@H234598');
const { PowerController, PowerMonitor } = imports.power;

const full = { start: 0, stop: 100 };
const preset = { start: 75, stop: 80 };
const custom = { start: 30, stop: 65 };
const selected = { ...preset, enabled: true, matchPowerSaver: false };

const binding = {
    token: 'test-token', bootId: 'test-boot', serial: 'test-serial',
    serviceOwner: ':1.23', path: '/test/battery',
};

function check(condition, message) {
    if (!condition)
        throw new Error(message);
}

function fixture(options = {}) {
    const snapshot = {
        battery: {
            ...binding, name: 'CMB1', identity: 'serial-checked', raw: options.baseline ?? full,
            owner: options.owner ?? false, preset, nativeSupported: options.native ?? false,
        },
        profile: 'balanced', onAC: false, state: 2, percentage: 80,
    };
    const operations = [];
    let state = options.state ?? null;
    const dependencies = {
        monitor: {
            watch() {},
            read: async () => ({ ...snapshot, battery: { ...snapshot.battery } }),
            async enable(battery, enabled) {
                operations.push(['native', battery.name, enabled]);
                snapshot.battery.owner = enabled;
                snapshot.battery.raw = enabled ? preset : full;
            },
            destroy() {},
        },
        journal: {
            load: () => state,
            save: value => { state = value; },
        },
        writer: async (battery, expected, target) => {
            operations.push(['custom', battery.name, expected, target]);
            snapshot.battery.raw = target;
        },
    };
    const controller = new PowerController(() => {}, dependencies);
    return { snapshot, operations, dependencies, controller };
}

async function test() {
    {
        const { controller, snapshot, operations } = fixture({ baseline: custom });
        controller.profile = selected;
        await controller.apply('profile');
        check(snapshot.battery.raw === preset || snapshot.battery.raw.stop === preset.stop, 'Apply profile');
        controller.profile = { ...custom, enabled: true, matchPowerSaver: false };
        await controller.apply('profile');
        await controller.apply('default');
        check(controller.state === null && snapshot.battery.raw.stop === custom.stop, 'Restore baseline');
        check(operations.length === 2, 'Avoid writes when already effective');
    }
    {
        const { controller, snapshot, operations } = fixture();
        controller.profile = { ...selected, matchPowerSaver: true };
        await controller.apply('profile');
        check(operations.length === 0, 'Balanced profile allows full charging');
        snapshot.profile = null;
        await controller.apply('profile');
        check(controller.error && operations.length === 0, 'Missing daemon keeps prior live values');
        snapshot.profile = 'power-saver';
        await controller.refresh();
        check(snapshot.battery.raw.stop === 80 && !controller.error, 'Power saver applies thresholds');
        snapshot.profile = 'performance';
        await controller.refresh();
        check(snapshot.battery.raw.stop === 100, 'Performance allows full charging');
    }
    {
        const { controller, snapshot, dependencies } = fixture({ native: true });
        controller.profile = selected;
        await controller.apply('profile');
        check(controller.state.owner && snapshot.battery.owner, 'Native UPower preset applied and journaled');
        await controller.apply('full');
        check(controller.state.override && !controller.state.owner && !snapshot.battery.owner, 'UPower suspended for full charging');
        const restarted = new PowerController(() => {}, dependencies);
        restarted.profile = selected;
        snapshot.percentage = 100;
        snapshot.state = 4;
        await restarted.refresh();
        check(restarted.state.override, '100 percent away from mains must not end override');
        snapshot.onAC = true;
        snapshot.percentage = 96;
        await restarted.refresh();
        check(restarted.state.override, 'Full status below 100 percent must not end override');
        snapshot.percentage = 100;
        await restarted.refresh();
        check(!restarted.state.override && restarted.state.owner, 'Full on mains resumes selected profile');
        await restarted.apply('default');
        check(restarted.state === null && !snapshot.battery.owner && snapshot.battery.raw.stop === 100,
            'System Default releases applet-owned UPower preset');
    }
    {
        const { controller, snapshot, operations } = fixture({ owner: true, native: true, baseline: preset });
        controller.profile = selected;
        await controller.apply('profile');
        check(!controller.error && !controller.state && operations.length === 0, 'Externally owned preset can be observed');
        await controller.apply('full');
        check(controller.error && operations.length === 0 && snapshot.battery.owner,
            'Foreign native ownership is never disabled');
    }
    {
        const { controller, snapshot, operations, dependencies } = fixture({
            baseline: preset,
            state: {
                version: 2, binding: { ...binding }, identity: 'serial-checked', baseline: full, applied: full,
                owner: false, override: false, pending: {
                    target: preset, owner: false, override: false, release: false,
                },
            },
        });
        await controller.refresh();
        check(controller.state.applied.stop === 80 && !controller.state.pending,
            'Restart recovers an already committed write');
        snapshot.battery.raw = custom;
        const restarted = new PowerController(() => {}, dependencies);
        await restarted.apply('default');
        check(restarted.error && operations.length === 0, 'External thresholds survive release attempt');
    }
    {
        const { controller, dependencies, operations } = fixture();
        controller.profile = selected;
        const read = dependencies.monitor.read;
        let release;
        dependencies.monitor.read = () => new Promise(resolve => {
            release = async () => resolve(await read());
            dependencies.monitor.read = read;
        });
        const refreshing = controller.refresh();
        const applying = controller.apply('profile');
        await release();
        await Promise.all([refreshing, applying]);
        check(operations.length === 1, 'Selection waits for in-flight monitor refresh');
    }

    {
        const { controller, snapshot, operations, dependencies } = fixture({ native: true });
        const failing = new PowerController(() => {}, {
            ...dependencies, writer: async () => { throw new Error('Test denied'); },
        });
        failing.profile = selected;
        await failing.apply('profile');
        failing.profile = { ...custom, enabled: true };
        await failing.apply('profile');
        check(failing.error.includes('wiederhergestellt') && snapshot.battery.owner &&
            snapshot.battery.raw.stop === 80 && operations.length === 3,
        'Restore the applet-owned UPower preset after the custom path failed');
        controller.destroy();
    }

    {
        const { controller, snapshot, dependencies, operations } = fixture();
        controller.profile = { ...selected, matchPowerSaver: true };
        snapshot.profile = 'power-saver';
        const writer = dependencies.writer;
        const switching = new PowerController(() => {}, {
            ...dependencies,
            writer: async (...args) => {
                await writer(...args);
                snapshot.profile = 'balanced';
            },
        });
        switching.profile = controller.profile;
        check(!await switching.apply('profile') && switching.error.includes('Energieprofil'),
            'A coupled profile cannot be selected when readback demands a different target');
        check(switching.snapshot.profile === 'balanced' && snapshot.battery.raw.stop === 80,
            'Post-write read can observe a PPD transition');
        await switching.refresh();
        check(snapshot.battery.raw.stop === 100 && operations.length === 2,
            'Refresh compares actual and desired values even after the transition is consumed');
    }
    {
        const { controller, operations } = fixture({
            state: {
                version: 2, binding: { ...binding }, identity: 'serial-checked', baseline: full, applied: preset,
                owner: true, override: false,
            },
        });
        await controller.apply('default');
        check(!controller.state && operations.length === 0,
            'A reset to the verified pre-ownership baseline clears an obsolete journal without writes');
    }
    {
        const { controller, operations } = fixture({
            baseline: { start: 0, stop: 80 },
            state: {
                version: 2, binding: { ...binding }, identity: 'serial-checked', baseline: full, applied: full,
                owner: false, override: false, pending: {
                    target: preset, owner: false, override: false, release: false,
                },
            },
        });
        await controller.apply('default');
        check(controller.state?.pending && controller.error.includes('Wiederherstellung') &&
            operations.length === 0, 'An interrupted partial pair fails closed with explicit recovery');
    }
    {
        const expected = {
            ...binding, token: 'same-device-token', serviceOwner: ':1.11',
            owner: false, nativeSupported: true, raw: full, preset,
        };
        let rejected = false;
        try {
            await PowerMonitor.prototype.enable.call({
                read: async () => ({ battery: { ...expected, serviceOwner: ':1.99' } }),
            }, expected, true);
        } catch (error) {
            rejected = String(error).includes('UPower');
        }
        check(rejected, 'A replacement UPower service never receives a stale write');
    }
    {
        const UPOWER = 'org.freedesktop.UPower';
        const UPOWER_PATH = '/org/freedesktop/UPower';
        const path = UPOWER_PATH + '/devices/battery_test';
        const deliveries = [];
        let ownerChanged = false;
        let ownerReads = 0;
        const bus = {
            call(destination, object, iface, method, parameters, replyType, flags, timeout,
                cancellation, callback) {
                deliveries.push([destination, object, method]);
                let response;
                if (method === 'GetNameOwner')
                    response = [ownerChanged && ++ownerReads === 2 ? ':1.24' : ':1.23'];
                else if (method === 'EnumerateDevices')
                    response = [[path]];
                else if (object === path)
                    response = [{ NativePath: new GLib.Variant('s', 'CINNABAT_TEST_ONLY'),
                        Type: new GLib.Variant('u', 2), PowerSupply: new GLib.Variant('b', true),
                        IsPresent: new GLib.Variant('b', true), IsRechargeable: new GLib.Variant('b', true),
                        ChargeThresholdEnabled: new GLib.Variant('b', false) }];
                else if (object === UPOWER_PATH)
                    response = [{ OnBattery: new GLib.Variant('b', false) }];
                else
                    response = new Error('test service unavailable');
                callback(this, response);
            },
            call_finish(response) {
                if (response instanceof Error)
                    throw response;
                return { deep_unpack: () => response };
            },
        };
        const snapshot = await PowerMonitor.prototype.read.call({ _bus: bus });
        check(snapshot.battery?.name === 'CINNABAT_TEST_ONLY' && !snapshot.issue &&
            snapshot.percentage === null, 'Missing DisplayDevice preserves battery discovery');
        check(deliveries.filter(([, object]) => object === path).every(([destination]) => destination === ':1.23'),
            'Device reads bind the enumerating service instance');
        ownerChanged = true;
        const discarded = await PowerMonitor.prototype.read.call({ _bus: bus });
        check(ownerReads === 2 && !discarded.battery && discarded.issue.includes('gewechselt'),
            'A former owner can answer under its unique name but its snapshot is discarded');
    }

    for (const changed of [{ token: 'replacement-token' }, { serviceOwner: ':1.55' }]) {
        const { snapshot, operations, dependencies } = fixture();
        const writer = dependencies.writer;
        const controller = new PowerController(() => {}, {
            ...dependencies, writer: async (...args) => {
                await writer(...args);
                Object.assign(snapshot.battery, changed);
            },
        });
        check(!await controller.apply('profile', selected) && controller.state.pending,
            'Do not confirm a write against a replacement battery or daemon');
        const restarted = new PowerController(() => {}, dependencies);
        await restarted.refresh();
        check(restarted.state.pending && !await restarted.apply('default') && operations.length === 1,
            'A pending journal must not rebind after replacement');
    }
    {
        const { snapshot, operations, dependencies, controller } = fixture();
        snapshot.battery.serial = '   ';
        check(!await controller.apply('profile', selected) && !controller.state &&
            controller.issue.includes('Seriennummer') && controller.snapshot.percentage === 80,
            'A battery without a serial stays readable while the controller refuses writes');
        dependencies.journal.save({
            version: 2, binding: { ...binding, serial: '   ' }, identity: 'serial-checked',
            baseline: full, applied: preset, owner: false, override: false,
        });
        snapshot.battery.raw = preset;
        const restarted = new PowerController(() => {}, dependencies);
        check(!await restarted.apply('default') && restarted.state && operations.length === 0,
            'Identical live values and device token cannot establish ownership without a serial');
    }
    {
        const { snapshot, operations, dependencies, controller } = fixture();
        await controller.apply('profile', selected);
        Object.assign(snapshot.battery, { bootId: 'new-boot', token: 'new-token', serviceOwner: ':1.25' });
        const restarted = new PowerController(() => {}, dependencies);
        await restarted.refresh();
        check(restarted.state.binding.token === 'new-token' && await restarted.apply('default') &&
            operations.length === 2, 'A verified stable serial and retained live state rebind a committed journal');
    }
    {
        const { snapshot, operations, dependencies, controller } = fixture();
        controller.profile = { ...selected, matchPowerSaver: true };
        await controller.apply('profile');
        snapshot.profile = 'power-saver';
        const read = dependencies.monitor.read;
        let reads = 0;
        dependencies.monitor.read = async () => {
            const current = await read();
            if (++reads === 2)
                current.profile = null;
            return current;
        };
        await controller.refresh();
        check(controller.error && operations.length === 0, 'Fresh apply read reports transient PPD failure');
        await controller.refresh();
        check(!controller.error && operations.length === 1 && snapshot.battery.raw.stop === 80,
            'Returning to the same mode after the outage triggers a single retry');
        await controller.refresh();
        check(operations.length === 1, 'Do not retry after confirming the correct thresholds');
    }

    for (const native of [false, true]) {
        const { snapshot, operations, dependencies } = fixture({ native });
        let entered;
        let finish;
        const started = new Promise(resolve => { entered = resolve; });
        const inFlight = new Promise(resolve => { finish = resolve; });
        let journalChanges = 0;
        const save = dependencies.journal.save;
        dependencies.journal.save = value => {
            journalChanges++;
            save(value);
        };
        if (native) {
            const enable = dependencies.monitor.enable;
            dependencies.monitor.enable = async (...args) => {
                entered();
                await inFlight;
                await enable(...args);
            };
        } else {
            const write = dependencies.writer;
            dependencies.writer = async (...args) => {
                entered();
                await inFlight;
                await write(...args);
            };
        }
        const controller = new PowerController(() => {}, dependencies);
        const applying = controller.apply('profile', selected);
        await started;
        controller.destroy();
        finish();
        check(!await applying && controller.state.pending && journalChanges === 1 &&
            operations.length === 1 && snapshot.battery.raw.stop === 80,
            'Removal preserves the pending journal when a dispatched native or helper write finishes');
        await controller.apply('default');
        await controller.refresh();
        check(journalChanges === 1 && operations.length === 1,
            'A removed applet schedules no write or journal recovery');
    }

    print('19 Cinnabat controller scenarios passed');
}

const loop = new GLib.MainLoop(null, false);
let failed = false;
test().catch(error => {
    failed = true;
    printerr(error.stack || error.message);
}).finally(() => loop.quit());
loop.run();
if (failed)
    imports.system.exit(1);
