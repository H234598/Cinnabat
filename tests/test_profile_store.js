/* Contract test for the GJS module, loaded without an applet or Cinnamon lifecycle. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const subprocessCalls = [];
let stateExists = false;
let stateBytes = Buffer.alloc(0);
const GLib = {
    FileTest: { EXISTS: 1 },
    getenv: () => null,
    get_home_dir: () => '/home/test',
    build_filenamev: parts => path.join(...parts),
    file_test: () => stateExists,
    file_get_contents: () => [true, stateBytes],
};
const Gio = {
    SubprocessFlags: { STDOUT_PIPE: 1, STDERR_PIPE: 2 },
    Subprocess: {
        new(argv) {
            subprocessCalls.push(argv);
            return { communicate_utf8: () => [true, '', ''], get_successful: () => true };
        },
    },
};
const imports = {
    gi: { GLib, Gio },
    byteArray: { toString: bytes => Buffer.from(bytes).toString('utf8') },
    ui: { extension: { getCurrentExtension: () => { throw new Error('unexpected lifecycle lookup'); } } },
};
const context = { imports };
const source = fs.readFileSync(path.join(__dirname, '../applet/cinnabat@H234598/profileStore.js'), 'utf8');
vm.runInNewContext(source, context, { filename: 'profileStore.js' });

const appletDirectory = '/installed/cinnabat@H234598';
const store = new context.ProfileStore(appletDirectory);
assert.deepEqual(JSON.parse(JSON.stringify(store.load())), {
    version: 1,
    activeId: null,
    profiles: [{ id: 'standard', name: 'Standard', start: 75, stop: 80,
        enabled: true, matchPowerSaver: false }],
});

const confirmed = store.load().profiles[0];
assert.throws(() => store.setActive('standard'), /bestätigte Laderegel fehlt/);
store.setActive('standard', confirmed);
store.setActive(null);
assert.deepEqual(subprocessCalls.map(argv => Array.from(argv)), [
    ['python3', path.join(appletDirectory, 'settings.py'), '--set-active', 'standard',
        '{"start":75,"stop":80,"enabled":true,"matchPowerSaver":false}'],
    ['python3', path.join(appletDirectory, 'settings.py'), '--set-active', ''],
]);

stateExists = true;
stateBytes = Buffer.from(JSON.stringify({ version: 1, activeId: null, profiles: [{
    id: 'standard', name: 'Standard', start: 70, stop: 60,
    enabled: true, matchPowerSaver: false,
}] }));
assert.throws(() => store.load(), /widersprüchliche Werte/);

console.log('ProfileStore constructor, defaults, and synchronous setActive contract passed');
