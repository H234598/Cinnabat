/* Run from the repository root with node tests/test_power_menu.js. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('applet/cinnabat@H234598/applet.js', 'utf8');
const sandbox = {
    imports: {
        gi: {},
        ui: {
            applet: { IconApplet: class {} },
            extension: {
                getCurrentExtension: () => ({ imports: { profileStore: {}, power: {} } }),
            },
        },
    },
};
vm.runInNewContext(`${source}\nthis.choose = CinnabatApplet.prototype._choose;`, sandbox);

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

    console.log('5 Cinnabat menu scenarios passed');
}

test().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
