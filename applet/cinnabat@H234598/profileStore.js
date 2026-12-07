/* Shared, versioned profile state for the Cinnabat applet and settings. */
var ProfileStore = class ProfileStore {
    constructor(appletDirectory) {
        const GLib = imports.gi.GLib;
        this._Gio = imports.gi.Gio;
        this._GLib = GLib;
        if (typeof appletDirectory !== 'string' || !appletDirectory)
            throw new Error('Das Applet-Verzeichnis muss an ProfileStore übergeben werden.');
        const configHome = GLib.getenv('XDG_CONFIG_HOME') || GLib.build_filenamev([GLib.get_home_dir(), '.config']);
        this._directory = GLib.build_filenamev([configHome, 'cinnabat']);
        this._path = GLib.build_filenamev([this._directory, 'profiles.json']);
        this._script = GLib.build_filenamev([appletDirectory, 'settings.py']);
        this._monitor = null;
        this._watchers = [];
        this._pending = 0;
    }

    _defaults() {
        return { version: 1, activeId: null, profiles: [
            { id: 'standard', name: 'Standard', start: 75, stop: 80, enabled: true, matchPowerSaver: false }
        ] };
    }

    _normalize(data) {
        if (!data || data.version !== 1 || !Array.isArray(data.profiles))
            throw new Error('Das gespeicherte Ladeprofilformat wird nicht unterstützt.');
        const profiles = data.profiles.map(p => {
            if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' ||
                typeof p.start !== 'number' || typeof p.stop !== 'number')
                throw new Error('Das gespeicherte Ladeprofil enthält ungültige Felder.');
            return { id: p.id, name: p.name.trim(), start: p.start, stop: p.stop,
                enabled: p.enabled === true, matchPowerSaver: p.matchPowerSaver === true };
        });
        const ids = new Set();
        for (const profile of profiles) {
            if (!profile.id || !profile.name || ids.has(profile.id) || !Number.isInteger(profile.start) ||
                !Number.isInteger(profile.stop) || profile.start < 0 || profile.start > 99 ||
                profile.stop < 1 || profile.stop > 100 || profile.start >= profile.stop)
                throw new Error('Das gespeicherte Ladeprofil enthält ungültige oder widersprüchliche Werte.');
            ids.add(profile.id);
        }
        const activeId = typeof data.activeId === 'string' && profiles.some(p => p.id === data.activeId) ? data.activeId : null;
        return { version: 1, activeId, profiles };
    }

    load() {
        try {
            if (!this._GLib.file_test(this._path, this._GLib.FileTest.EXISTS))
                return this._defaults();
            const [ok, bytes] = this._GLib.file_get_contents(this._path);
            if (!ok) throw new Error('Die gespeicherten Ladeprofile konnten nicht gelesen werden.');
            return this._normalize(JSON.parse(imports.byteArray.toString(bytes)));
        } catch (e) {
            throw e;
        }
    }

    setActive(idOrNull, confirmedProfile) {
        const argv = ['python3', this._script, '--set-active', idOrNull ?? ''];
        if (idOrNull !== null) {
            if (!confirmedProfile || confirmedProfile.id !== idOrNull)
                throw new Error('Die bestätigte Laderegel fehlt für das ausgewählte Profil.');
            const { start, stop, enabled, matchPowerSaver } = confirmedProfile;
            argv.push(JSON.stringify({ start, stop, enabled, matchPowerSaver }));
        }
        const proc = this._Gio.Subprocess.new(argv,
            this._Gio.SubprocessFlags.STDOUT_PIPE | this._Gio.SubprocessFlags.STDERR_PIPE);
        const [, stdout, stderr] = proc.communicate_utf8(null, null);
        if (!proc.get_successful())
            throw new Error(stderr || stdout || 'Das Ladeprofil konnte nicht gespeichert werden.');
    }

    watch(callback) {
        this._watchers.push(callback);
        if (!this._monitor) {
            try {
                this._GLib.mkdir_with_parents(this._directory, 0o700);
                const file = this._Gio.File.new_for_path(this._directory);
                this._monitor = file.monitor_directory(this._Gio.FileMonitorFlags.NONE, null);
                this._monitor.connect('changed', () => {
                    if (this._pending) this._GLib.source_remove(this._pending);
                    this._pending = this._GLib.timeout_add(this._GLib.PRIORITY_DEFAULT, 80, () => {
                        this._pending = 0;
                        const state = this.load();
                        this._watchers.slice().forEach(fn => fn(state));
                        return this._GLib.SOURCE_REMOVE;
                    });
                });
            } catch (e) {
                logError(e, 'Cinnabat konnte Profiländerungen nicht beobachten');
            }
        }
        return () => { this._watchers = this._watchers.filter(fn => fn !== callback); };
    }

    destroy() {
        if (this._pending) this._GLib.source_remove(this._pending);
        this._pending = 0;
        if (this._monitor) this._monitor.cancel();
        this._monitor = null;
        this._watchers = [];
    }
};
