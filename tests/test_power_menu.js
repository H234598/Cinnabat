/* Run from the repository root with node tests/test_power_menu.js. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const directory = 'applet/cinnabat@H234598';
const power = { imports: { gi: {} } };
vm.runInNewContext(fs.readFileSync(`${directory}/power.js`, 'utf8'), power);
const source = fs.readFileSync(`${directory}/applet.js`, 'utf8');
const sandbox = {
    imports: {
        gi: {},
        ui: {
            applet: { IconApplet: class {} },
            popupMenu: { OrnamentType: { DOT: 1 } },
            extension: {
                getCurrentExtension: () => ({ imports: { profileStore: {}, power } }),
            },
        },
    },
};
vm.runInNewContext(`${source}\nthis.choose = CinnabatApplet.prototype._choose;
this.render = CinnabatApplet.prototype._render;`, sandbox);

function testChargeLimit() {
    let menu;
    let tooltip;
    const raw = { start: 60, stop: 75 };
    const profile = { id: 'desk', name: 'Desk', enabled: true, ...raw };
    const snapshot = { battery: { raw, owner: false }, onAC: true, percentage: 99, state: 4 };
    const button = { setSensitive() {}, setOrnament() {} };
    const applet = {
        _items: new Map(),
        _fullItem: button,
        _defaultItem: button,
        _statusItem: { label: { set_text(text) { menu = text; } } },
        set_applet_tooltip(text) { tooltip = text; },
        _activeProfile: () => profile,
    };
    const aboveLimit = /Akku 99 % · lädt nicht – AC Power \(über der Ladegrenze von 75 %\)/;
    const render = (snapshotChanges = {}, controllerChanges = {}) => {
        applet._controller = {
            snapshot: { ...snapshot, ...snapshotChanges },
            state: { override: false, applied: raw },
            ...controllerChanges,
        };
        sandbox.render.call(applet);
    };

    render();
    assert.match(menu, aboveLimit);
    assert.match(tooltip, aboveLimit);
    assert.doesNotMatch(tooltip, /voll gemeldet|UPower meldet aktive Ladegrenzen/);

    render({ state: 5 });
    assert.match(menu, aboveLimit);
    assert.match(tooltip, aboveLimit);

    render({ state: 1 });
    for (const text of [menu, tooltip])
        assert.match(text, /Akku 99 % · lädt trotz Ladegrenze von 75 %/);

    for (const onAC of [true, false, undefined]) {
        render({ state: 2, onAC });
        const expected = onAC ? 'Akku 99 % · entlädt – AC Power' : 'Akku 99 % · entlädt';
        for (const text of [menu, tooltip])
            assert.ok(text.split('\n').includes(expected), text);
    }

    for (const onAC of [false, undefined]) {
        render({ state: 4, onAC });
        for (const text of [menu, tooltip])
            assert.ok(text.split('\n').includes('Akku 99 % · voll gemeldet'), text);
        render({ state: 5, onAC });
        for (const text of [menu, tooltip])
            assert.ok(text.split('\n').includes('Akku 99 % · Laden steht aus'), text);
    }

    for (const [snapshotChanges, controllerChanges] of [
        [{ percentage: 75 }],
        [{ percentage: 75, state: 5 }],
        [{ battery: { raw: { start: 60, stop: 80 }, owner: false } }],
        [{ battery: { raw: null, owner: true, preset: raw } }],
        [{}, { state: { override: true } }],
        [{}, { busy: true }],
        [{}, { readError: 'UPower read failed' }],
        [{}, { issue: 'Battery binding mismatch' }],
    ]) {
        render(snapshotChanges, controllerChanges);
        for (const text of [menu, tooltip]) {
            assert.doesNotMatch(text, /über der Ladegrenze/);
            assert.match(text, /Akku (75|99) % · lädt nicht – AC Power/);
        }
    }

    render({}, { state: { override: true } });
    assert.match(menu, /Load to 100%/);
    assert.match(tooltip, /Load to 100%/);
}

async function test() {
    const performed = [];
    const saved = [];
    let accepted = true;
    let failSave = false;
    const profile = { id: 'existing', name: 'Existing' };
    const other = { id: 'other', name: 'Other' };
    const applet = {
        _controller: {
            state: { override: true },
            async apply(action, requested = null) {
                performed.push([action, requested?.id ?? null]);
                if (accepted)
                    this.state = null;
                return accepted;
            },
        },
        _profiles: { activeId: profile.id, profiles: [profile, other] },
        _store: {
            setActive(id, requested) {
                saved.push([id, requested]);
                if (failSave)
                    throw new Error('test profile store unavailable');
            },
        },
        _activeProfile: () => profile,
        _loadProfiles() {},
        _render() {},
        _reconcileProfile() {},
    };

    await sandbox.choose.call(applet, 'profile', profile.id);
    assert.deepEqual(performed, [['profile', 'existing']]);
    assert.deepEqual(saved, [[profile.id, profile]],
        'Reselecting the existing profile validates the confirmed rule under the store lock');

    failSave = true;
    applet._controller.state = { override: true };
    await sandbox.choose.call(applet, 'default');
    assert.deepEqual(performed.at(-1), ['default', null]);
    assert.equal(applet._controller.state, null);
    assert.deepEqual(saved.at(-1), [null, undefined], 'Default calls the hardware path before writing the store');
    assert.match(applet._storeError, /Ladesteuerung zurückgegeben/);
    assert.equal(applet._releasedWithStoreError, true);

    accepted = false;
    await sandbox.choose.call(applet, 'profile', other.id);
    assert.deepEqual(performed.at(-1), ['profile', 'other']);
    assert.equal(saved.length, 2, 'A failed application leaves the previous selection unchanged');
    assert.equal(applet._profiles.activeId, profile.id);

    accepted = true;
    await sandbox.choose.call(applet, 'profile', other.id);
    assert.deepEqual(saved.at(-1), [other.id, other],
        'A verified application saves the profile selection together with the confirmed rule');
    assert.equal(applet._profiles.activeId, profile.id);
    assert.match(applet._selectionError, /„Other“ sind wirksam/);
    assert.equal(applet._controller.profile, null, 'Suppress automatic profile rules until the discrepancy is resolved');

    applet._controller.apply = async () => {
        applet._removed = true;
        return true;
    };
    await sandbox.choose.call(applet, 'profile', other.id);
    assert.equal(saved.length, 3, 'A removed applet does not persist an in-flight selection');

    testChargeLimit();
    console.log('Cinnabat menu selection and charge-limit scenarios passed');
}

test().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
