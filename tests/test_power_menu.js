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
    let saveAttempts = 0;
    const profile = { id: 'existing' };
    const applet = {
        _controller: {
            state: { override: true },
            async apply(action) {
                performed.push(action);
                this.state = null;
            },
        },
        _profiles: { activeId: profile.id },
        _store: {
            setActive() {
                saveAttempts++;
                throw new Error('test profile store unavailable');
            },
        },
        _activeProfile: () => profile,
        _render() {},
        _reconcileProfile() {},
    };

    await sandbox.choose.call(applet, 'profile', profile.id);
    assert.deepEqual(performed, ['profile']);
    assert.equal(saveAttempts, 0, 'Reselecting the existing profile cancels the override without rewriting the store');

    applet._controller.state = { override: true };
    await sandbox.choose.call(applet, 'default');
    assert.deepEqual(performed, ['profile', 'default']);
    assert.equal(applet._controller.state, null);
    assert.equal(saveAttempts, 1, 'Default calls the hardware path before writing the store');
    assert.match(applet._storeError, /Ladesteuerung zurückgegeben/);
    assert.equal(applet._releasedWithStoreError, true);

    console.log('2 Cinnabat menu scenarios passed');
}

test().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
