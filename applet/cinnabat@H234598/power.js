const { Gio, GLib } = imports.gi;
const ByteArray = imports.byteArray;

const DBUS = 'org.freedesktop.DBus';
const UPOWER = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const DEVICE = `${UPOWER}.Device`;
const DISPLAY = `${UPOWER_PATH}/devices/DisplayDevice`;
const LOGIN = 'org.freedesktop.login1';
const PROFILES = [
    [`${UPOWER}.PowerProfiles`, `${UPOWER_PATH}/PowerProfiles`],
    ['net.hadess.PowerProfiles', '/net/hadess/PowerProfiles'],
];
const HELPER = '/usr/local/libexec/cinnabat-thresholds';
const PKEXEC = '/usr/bin/pkexec';
const SYSFS = '/sys/class/power_supply';
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const FULL = { start: 0, stop: 100 };

function readFile(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return ByteArray.toString(bytes).trim();
}

function validPair(pair) {
    return pair && Number.isInteger(pair.start) && Number.isInteger(pair.stop) &&
        pair.start >= 0 && pair.start < pair.stop && pair.stop <= 100;
}

function equalPair(a, b) {
    return Boolean(a && b && a.start === b.start && a.stop === b.stop);
}

function batteryBinding(battery) {
    return {
        token: battery.token, bootId: battery.bootId, serial: battery.serial,
        serviceOwner: battery.serviceOwner, path: battery.path,
    };
}

function readableBinding(binding) {
    return binding && ['token', 'bootId', 'serviceOwner', 'path']
        .every(key => typeof binding[key] === 'string' && binding[key].length > 0) &&
        typeof binding.serial === 'string';
}

function validBinding(binding) {
    return readableBinding(binding) && binding.serial.trim().length > 0;
}

function sameBinding(binding, battery) {
    return validBinding(binding) && validBinding(battery) &&
        Object.keys(binding).every(key => binding[key] === battery[key]);
}

function sameBattery(state, battery) {
    const binding = state.binding;
    if (!validBinding(binding) || !validBinding(battery) || state.identity !== battery.identity)
        return false;
    if (binding.bootId === battery.bootId)
        return binding.token === battery.token;
    return Boolean(binding.serial && binding.serial === battery.serial);
}

function thresholds(name) {
    try {
        const base = `${SYSFS}/${name}/charge_control_`;
        const start = readFile(`${base}start_threshold`);
        const stop = readFile(`${base}end_threshold`);
        const valid = /^(0|[1-9][0-9]?|100)$/;
        const pair = { start: Number(start), stop: Number(stop) };
        return valid.test(start) && valid.test(stop) && validPair(pair) ? pair : null;
    } catch (error) {
        return null;
    }
}

function call(bus, name, path, iface, method, parameters = null) {
    return new Promise((resolve, reject) => {
        bus.call(name, path, iface, method, parameters, null,
            Gio.DBusCallFlags.NO_AUTO_START, 3000, null, (connection, result) => {
                try {
                    resolve(connection.call_finish(result).deep_unpack());
                } catch (error) {
                    reject(error);
                }
            });
    });
}

async function properties(bus, name, path, iface) {
    const [values] = await call(bus, name, path, 'org.freedesktop.DBus.Properties',
        'GetAll', new GLib.Variant('(s)', [iface]));
    return Object.fromEntries(Object.entries(values)
        .map(([key, value]) => [key, value.deep_unpack()]));
}

async function activeProfile(bus) {
    for (const [name, path] of PROFILES) {
        try {
            const values = await properties(bus, name, path, name);
            if (typeof values.ActiveProfile === 'string' && values.ActiveProfile.length)
                return values.ActiveProfile;
        } catch (error) {
            // The other supported service may own the interface on this system.
        }
    }
    return null;
}

function batteryInfo(values, path, serviceOwner) {
    const name = values.NativePath?.split('/').pop();
    if (!name || !NAME.test(name))
        return null;
    let bootId = null;
    let token = null;
    const serial = typeof values.Serial === 'string' ? values.Serial : '';
    const device = [name, values.Vendor ?? '', values.Model ?? '', serial];
    try {
        bootId = readFile('/proc/sys/kernel/random/boot_id');
        const info = Gio.File.new_for_path(`${SYSFS}/${name}`)
            .query_info('unix::inode', Gio.FileQueryInfoFlags.NONE, null);
        const snapshotId = JSON.stringify([...device, bootId, String(info.get_attribute_uint64('unix::inode'))]);
        token = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, snapshotId, -1);
    } catch (error) {
        // A missing physical identity leaves this battery read-only.
    }
    // Preserve the existing journal identity format.
    const identity = JSON.stringify([name, values.Vendor, values.Model, values.Serial,
        serial ? null : bootId]);
    const preset = { start: values.ChargeStartThreshold, stop: values.ChargeEndThreshold };
    return {
        name, identity, raw: thresholds(name),
        capacity: values.Capacity,
        path, serviceOwner, token, bootId, serial, owner: values.ChargeThresholdEnabled,
        nativeSupported: values.ChargeThresholdSupported === true &&
            (values.ChargeThresholdSettingsSupported & 3) === 3,
        preset: validPair(preset) ? preset : null,
    };
}

var PowerMonitor = class PowerMonitor {
    constructor() {
        this._bus = Gio.DBus.system;
        this._subscriptions = [];
        this._timer = 0;
    }

    watch(callback) {
        const bus = this._bus;
        const changed = 'org.freedesktop.DBus.Properties';
        const dbus = 'org.freedesktop.DBus';
        const subscribe = (sender, iface, signal, path, arg0) => {
            this._subscriptions.push(bus.signal_subscribe(sender, iface, signal, path, arg0,
                Gio.DBusSignalFlags.NONE, callback));
        };
        subscribe(UPOWER, changed, 'PropertiesChanged', null, null);
        subscribe(UPOWER, UPOWER, 'DeviceAdded', UPOWER_PATH, null);
        subscribe(UPOWER, UPOWER, 'DeviceRemoved', UPOWER_PATH, null);
        for (const [name, path] of PROFILES)
            subscribe(name, changed, 'PropertiesChanged', path, null);
        for (const name of [UPOWER, ...PROFILES.map(([service]) => service)])
            subscribe(dbus, dbus, 'NameOwnerChanged', '/org/freedesktop/DBus', name);
        subscribe(LOGIN, `${LOGIN}.Manager`, 'PrepareForSleep', '/org/freedesktop/login1', null);
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            callback();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async read() {
        const bus = this._bus;
        let uptime = null;
        try {
            uptime = Number(readFile('/proc/uptime').split(' ')[0]);
        } catch (error) {
            // Charging operates independently of uptime reporting.
        }
        let root;
        let display;
        let paths;
        const readOwner = async () => {
            const [owner] = await call(bus, DBUS, '/org/freedesktop/DBus', DBUS,
                'GetNameOwner', new GLib.Variant('(s)', [UPOWER]));
            return owner;
        };
        let serviceOwner;
        try {
            serviceOwner = await readOwner();
            [root, display, [paths]] = await Promise.all([
                properties(bus, serviceOwner, UPOWER_PATH, UPOWER).catch(() => ({})),
                properties(bus, serviceOwner, DISPLAY, DEVICE).catch(() => ({})),
                call(bus, serviceOwner, UPOWER_PATH, UPOWER, 'EnumerateDevices'),
            ]);
        } catch (error) {
            return { profile: await activeProfile(bus), uptime, issue: 'UPower ist nicht erreichbar.' };
        }

        let battery = null;
        let issue = null;
        try {
            // Failure to inspect any enumerated device prevents a unique write target.
            const devices = await Promise.all(paths.filter(path => path !== DISPLAY)
                .map(async path => [path, await properties(bus, serviceOwner, path, DEVICE)]));
            const internal = devices.filter(([, values]) => values.Type === 2 &&
                values.PowerSupply === true && values.IsPresent === true &&
                values.IsRechargeable === true);
            if (internal.length === 1) {
                const [path, values] = internal[0];
                battery = batteryInfo(values, path, serviceOwner);
            }
            if (!battery)
                issue = internal.length > 1 ? 'Mehrere interne Akkus erkannt.' :
                    'Kein eindeutig geeigneter interner Akku erkannt.';
        } catch (error) {
            issue = 'Die internen Akkus konnten nicht eindeutig ermittelt werden.';
        }

        const profile = await activeProfile(bus);
        const finalOwner = await readOwner().catch(() => null);
        if (serviceOwner !== finalOwner)
            return { profile, uptime, issue: 'UPower hat während der Akkuabfrage gewechselt.' };
        return {
            battery, issue, uptime, profile,
            onAC: root.OnBattery === false,
            percentage: display.IsPresent === true ? display.Percentage : null,
            state: display.IsPresent === true ? display.State : null,
        };
    }

    async enable(battery, enabled, mayWrite = () => true) {
        const { battery: current } = await this.read();
        if (!mayWrite())
            throw new Error('Das Applet wurde vor der Ladeänderung entfernt.');
        if (!sameBinding(batteryBinding(battery), current) ||
            current.owner !== battery.owner || !current.nativeSupported ||
            !equalPair(current.raw, battery.raw) || !equalPair(current.preset, battery.preset))
            throw new Error('Akku, Ladegrenzen oder UPower haben sich vor der Änderung geändert.');
        return call(this._bus, current.serviceOwner, current.path, DEVICE, 'EnableChargeThreshold',
            new GLib.Variant('(b)', [enabled]));
    }

    destroy() {
        for (const id of this._subscriptions)
            this._bus.signal_unsubscribe(id);
        if (this._timer)
            GLib.source_remove(this._timer);
    }
};

var StateJournal = class StateJournal {
    constructor() {
        this._directory = GLib.build_filenamev([GLib.get_user_config_dir(), 'cinnabat']);
        this._path = GLib.build_filenamev([this._directory, 'threshold-state.json']);
    }

    load() {
        if (!GLib.file_test(this._path, GLib.FileTest.EXISTS))
            return null;
        const value = JSON.parse(readFile(this._path));
        if (![1, 2].includes(value.version) || typeof value.identity !== 'string' ||
            !validPair(value.baseline) || !validPair(value.applied) ||
            (value.version === 2 && !readableBinding(value.binding)) ||
            (value.owner !== undefined && typeof value.owner !== 'boolean') ||
            typeof value.override !== 'boolean' ||
            (value.pending && (!validPair(value.pending.target) ||
                (value.pending.owner !== undefined && typeof value.pending.owner !== 'boolean') ||
                typeof value.pending.override !== 'boolean' ||
                typeof value.pending.release !== 'boolean')))
            throw new Error('Das Protokoll der Ladegrenzen ist ungültig.');
        return { ...value, owner: value.owner ?? false, pending: value.pending ?
            { ...value.pending, owner: value.pending.owner ?? false } : undefined };
    }

    save(state) {
        if (GLib.mkdir_with_parents(this._directory, 0o700) !== 0)
            throw new Error('Das Verzeichnis für das Ladeprotokoll ist nicht verfügbar.');
        const file = Gio.File.new_for_path(this._path);
        if (state) {
            file.replace_contents(ByteArray.fromString(JSON.stringify(state)), null, false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } else if (file.query_exists(null)) {
            file.delete(null);
        }
    }
};

function writeThresholds(battery, expected, target) {
    const argv = [PKEXEC, '--disable-internal-agent', HELPER,
        battery.name, battery.serviceOwner, battery.token, expected.start, expected.stop, target.start, target.stop].map(String);
    return new Promise((resolve, reject) => {
        try {
            const process = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_PIPE);
            process.communicate_utf8_async(null, null, (child, result) => {
                try {
                    const [, stdout, stderr] = child.communicate_utf8_finish(result);
                    if (!child.get_successful()) {
                        const exit = child.get_if_exited() ? child.get_exit_status() : null;
                        if (exit === 126)
                            throw new Error('Die Administratoranfrage wurde abgebrochen.');
                        if (exit === 127)
                            throw new Error('Administratorberechtigung oder Polkit-Anmeldung fehlt.');
                        throw new Error(stderr.trim() || 'Der Ladegrenzen-Helfer meldet einen Fehler.');
                    }
                    if (!equalPair(JSON.parse(stdout), target))
                        throw new Error('Der Helfer konnte die gewünschten Grenzen nicht bestätigen.');
                    resolve();
                } catch (error) {
                    reject(error);
                }
            });
        } catch (error) {
            reject(error);
        }
    });
}

var profileTarget = function (profile, powerProfile) {
    if (!profile.enabled)
        return FULL;
    if (profile.matchPowerSaver) {
        if (!powerProfile)
            throw new Error('Das Energiesparprofil kann derzeit nicht ermittelt werden.');
        if (powerProfile !== 'power-saver')
            return FULL;
    }
    return { start: profile.start, stop: profile.stop };
};

var chargingFinished = function (snapshot) {
    return snapshot.onAC && snapshot.state === 4 && Number.isFinite(snapshot.percentage) &&
        snapshot.percentage >= 100;
};

var PowerController = class PowerController {
    constructor(changed, dependencies = {}) {
        this.snapshot = {};
        this.error = null;
        this.readError = null;
        this.busy = false;
        this.state = null;
        this.profile = null;
        this._changed = changed;
        this._monitor = dependencies.monitor ?? new PowerMonitor();
        this._journal = dependencies.journal ?? new StateJournal();
        this._writer = dependencies.writer ?? writeThresholds;
        this._toolsAvailable = Boolean(dependencies.writer) ||
            [HELPER, PKEXEC].every(path => GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE));
        try {
            this.state = this._journal.load();
        } catch (error) {
            this._journalError = error.message;
        }
    }

    start(profile) {
        this.profile = profile;
        this._monitor.watch(() => this.refresh());
        this.refresh();
    }

    get issue() {
        const battery = this.snapshot.battery;
        if (this._journalError)
            return this._journalError;
        if (this.snapshot.issue)
            return this.snapshot.issue;
        if (!battery)
            return 'Akkudaten werden gelesen.';
        if (!battery.serial?.trim())
            return 'Akku ohne verifizierbare Seriennummer. Cinnabat zeigt den Ladezustand nur lesend an.';
        if (this.state && !sameBinding(this.state.binding, battery))
            return 'Akku oder Systemstart stimmt mit dem Ladeprotokoll nicht überein. Siehe „Wiederherstellung“ in der Anleitung.';
        if (this.state && (!equalPair(battery.raw, this.state.applied) ||
            battery.owner !== this.state.owner))
            return 'Ladegrenzen oder Zuständigkeit haben sich geändert. Siehe „Wiederherstellung“ in der Anleitung.';
        if (battery.owner === true && !this.state?.owner)
            return 'UPower verwaltet die Ladegrenzen.';
        if (typeof battery.owner !== 'boolean')
            return 'Die Zuständigkeit für die Ladegrenzen ist unbekannt.';
        if (!battery.raw)
            return 'Der Treiber bietet keine zwei lesbaren Ladegrenzen.';
        if (!validBinding(battery))
            return 'Die aktuelle Akku-Identität konnte nicht bestätigt werden.';
        if (!this._toolsAvailable && !battery.nativeSupported)
            return 'Der Ladegrenzen-Helfer oder Polkit ist nicht installiert.';
        return null;
    }

    _save(state) {
        this._journal.save(state);
        this.state = state;
    }

    _acceptSnapshot(snapshot) {
        this.snapshot = snapshot;
        if (!snapshot.profile)
            this._lastCoupledAttempt = null;
    }

    _recoverState() {
        const state = this.state;
        const battery = this.snapshot.battery;
        if (!state || !battery || !sameBattery(state, battery))
            return;
        if (!state.pending) {
            if (!sameBinding(state.binding, battery) && state.binding.serial &&
                state.binding.serial === battery.serial && battery.owner === state.owner && equalPair(battery.raw, state.applied))
                this._save({ ...state, binding: batteryBinding(battery) });
            return;
        }
        if (!sameBinding(state.binding, battery))
            return;
        const { pending, ...previous } = state;
        if (battery.owner === pending.owner && equalPair(battery.raw, pending.target)) {
            this._save(pending.release ? null : {
                ...previous, owner: pending.owner, applied: pending.target, override: pending.override,
            });
        } else if (battery.owner === previous.owner && equalPair(battery.raw, previous.applied)) {
            this._save(previous);
        }
    }

    _assertOpen() {
        if (this._closed)
            throw new Error('Das Applet wurde entfernt. Das Ladeprotokoll bleibt zur Wiederherstellung erhalten.');
    }

    _confirmProfileTarget(action, profile, expected) {
        if (action !== 'profile' || !profile.matchPowerSaver || !profile.enabled)
            return;
        const current = this.snapshot.profile;
        if (!current || !equalPair(profileTarget(profile, current), expected))
            throw new Error('Das Energieprofil hat sich während der Ladeänderung geändert oder ist ausgefallen. Die Profilauswahl bleibt gespeichert wie zuvor. Der aktuelle Wert steht im Ladeprotokoll.');
    }

    async _write(state, pending, operation) {
        this._assertOpen();
        this._save({ ...state, pending });
        await operation();
        this._assertOpen();
        this._acceptSnapshot(await this._monitor.read());
        this._assertOpen();
        const actual = this.snapshot.battery;
        if (!sameBinding(state.binding, actual) || actual.owner !== pending.owner ||
            !equalPair(actual.raw, pending.target))
            throw new Error('Der Akku konnte die wirksamen Ladegrenzen oder ihre Zuständigkeit nicht bestätigen.');
        const committed = {
            version: 2, identity: state.identity, binding: state.binding, baseline: state.baseline,
            applied: pending.target, owner: pending.owner, override: pending.override,
        };
        this._save(pending.release ? null : committed);
        return committed;
    }

    async _restoreNative(previous) {
        this._assertOpen();
        this._acceptSnapshot(await this._monitor.read());
        this._assertOpen();
        this._recoverState();
        const battery = this.snapshot.battery;
        if (!sameBinding(previous.binding, battery) || !battery.nativeSupported ||
            battery.owner !== false || this.state?.pending || !equalPair(battery.raw, FULL) ||
            !equalPair(this.state?.applied, FULL) || !equalPair(battery.preset, previous.applied))
            throw new Error('Der Treiber meldet keinen eindeutig wiederherstellbaren UPower-Zustand.');
        await this._write(this.state, {
            target: previous.applied, owner: true, override: previous.override, release: false,
        }, () => this._monitor.enable(battery, true, () => !this._closed));
    }

    async refresh() {
        if (this._closed || this._reading || this.busy)
            return;
        this._reading = this._monitor.read();
        const previousProfile = this.snapshot.profile;
        const previousBattery = this.snapshot.battery;
        try {
            this._acceptSnapshot(await this._reading);
            if (this._closed)
                return;
            this._recoverState();
            this.readError = null;
        } catch (error) {
            this.readError = error.message;
            if (!this._closed)
                this._changed();
            return;
        } finally {
            this._reading = false;
        }
        this._changed();
        if (this.busy || this.issue)
            return;
        const full = chargingFinished(this.snapshot);
        const reachedFull = full && (!this._wasFull || !previousBattery ||
            (this.profile?.matchPowerSaver && previousProfile !== this.snapshot.profile));
        this._wasFull = full;
        if (this.state?.override && reachedFull)
            await this.apply(this.profile ? 'profile' : 'default');
        else if (this.state && !this.state.override && this.profile?.matchPowerSaver &&
            this.snapshot.profile) {
            const desired = profileTarget(this.profile, this.snapshot.profile);
            const actual = this.snapshot.battery?.raw;
            const key = JSON.stringify([desired, actual, this.snapshot.profile,
                this.snapshot.battery?.serviceOwner]);
            if (equalPair(desired, actual)) {
                this._lastCoupledAttempt = null;
            } else if (this._lastCoupledAttempt !== key) {
                this._lastCoupledAttempt = key;
                await this.apply('profile');
            }
        }
    }

    async apply(action, requestedProfile = this.profile) {
        if (this._closed || this.busy)
            return;
        this.error = null;
        this.busy = true;
        this._changed();
        let restoreNative = null;
        try {
            if (this._reading) {
                try {
                    await this._reading;
                } catch (error) {
                    // Retry using a fresh snapshot below.
                }
            }
            if (this._closed)
                return;
            this._acceptSnapshot(await this._monitor.read());
            this.readError = null;
            if (this._closed)
                return;
            this._recoverState();
            let battery = this.snapshot.battery;
            if (this._journalError)
                throw new Error(`${this._journalError} Siehe „Wiederherstellung“ in der Anleitung.`);
            if (action === 'default' && !this.state)
                return true;
            if (action === 'default' && !this._journalError && battery &&
                !this.state.pending && sameBattery(this.state, battery) &&
                ((battery.owner === false && equalPair(battery.raw, this.state.baseline)) ||
                    (!this.state.owner && battery.owner === true && equalPair(battery.raw, battery.preset)))) {
                this._save(null);
                return true;
            }
            if (battery && !battery.serial?.trim())
                throw new Error(this.issue);
            const desired = action === 'profile' ? profileTarget(requestedProfile, this.snapshot.profile) : null;
            if (!this.state && desired && battery && this.issue &&
                (equalPair(battery.raw, desired) || (battery.owner === true && !battery.raw &&
                    equalPair(battery.preset, desired))))
                return true;
            if (this.issue)
                throw new Error(this.issue);
            let state = this.state ?? {
                version: 2, identity: battery.identity, binding: batteryBinding(battery),
                baseline: battery.raw,
                applied: battery.raw, owner: false, override: false,
            };
            const target = action === 'full' ? FULL : action === 'default' ?
                state.baseline : desired;
            if (!validPair(target))
                throw new Error('Die Ladegrenzen des Profils sind ungültig.');
            const override = action === 'full';
            const release = action === 'default';
            if (!equalPair(battery.raw, target)) {
                if (state.owner) {
                    if (!this._toolsAvailable && !equalPair(target, FULL))
                        throw new Error('Für diese Ladegrenzen wird der Cinnabat-Helfer benötigt.');
                    if (!battery.nativeSupported || !equalPair(battery.raw, battery.preset))
                        throw new Error('Die von Cinnabat aktivierte UPower-Voreinstellung stimmt nicht mehr.');
                    if (equalPair(target, FULL)) {
                        await this._write(state, { target, owner: false, override, release },
                            () => this._monitor.enable(battery, false, () => !this._closed));
                        if (override)
                            this._wasFull = false;
                        this._confirmProfileTarget(action, requestedProfile, target);
                        return true;
                    }
                    const previous = state;
                    state = await this._write(state, {
                        target: FULL, owner: false, override: state.override, release: false,
                    }, () => this._monitor.enable(battery, false, () => !this._closed));
                    restoreNative = previous;
                    battery = this.snapshot.battery;
                }
                if (battery.nativeSupported && equalPair(battery.raw, FULL) &&
                    equalPair(state.baseline, FULL) && equalPair(target, battery.preset)) {
                    await this._write(state, { target, owner: true, override, release },
                        () => this._monitor.enable(battery, true, () => !this._closed));
                    restoreNative = null;
                    this._confirmProfileTarget(action, requestedProfile, target);
                    return true;
                }
                if (!this._toolsAvailable)
                    throw new Error('Für diese Ladegrenzen wird der Cinnabat-Helfer benötigt.');
                await this._write(state, { target, owner: false, override, release },
                    () => this._writer(battery, battery.raw, target));
            } else {
                this._save(release ? null : { ...state, override });
            }
            if (action === 'full')
                this._wasFull = false;
            restoreNative = null;
            this._confirmProfileTarget(action, requestedProfile, target);
            return true;
        } catch (error) {
            this.error = error.message;
            if (restoreNative && !this._closed) {
                try {
                    await this._restoreNative(restoreNative);
                    this.error += ' Die vorherige UPower-Voreinstellung wurde wiederhergestellt.';
                } catch (restoreError) {
                    this.error += ` Wiederherstellung fehlgeschlagen. ${restoreError.message}`;
                }
            }
            return false;
        } finally {
            this.busy = false;
            if (!this._closed)
                this._changed();
        }
    }

    destroy() {
        this._closed = true;
        this._monitor.destroy();
    }
};
