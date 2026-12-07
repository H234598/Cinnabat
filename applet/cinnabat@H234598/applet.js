const { Gio, GLib, Pango } = imports.gi;
const Applet = imports.ui.applet;
const PopupMenu = imports.ui.popupMenu;
const Extension = imports.ui.extension;

const { profileStore, power } = Extension.getCurrentExtension().imports;
const { ProfileStore } = profileStore;
const { PowerController, profileTarget } = power;

const STATE_LABELS = {
    1: 'lädt', 2: 'entlädt', 3: 'leer', 4: 'voll gemeldet',
    5: 'Laden steht aus', 6: 'Entladen steht aus',
};

function percentText(value) {
    return Number.isFinite(value) && value >= 0 ? `${Math.round(value)} %` : 'unbekannt';
}

function uptimeText(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0)
        return 'unbekannt';
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor(seconds / 3600) % 24;
    const minutes = Math.floor(seconds / 60) % 60;
    return days ? `${days} d ${hours} h ${minutes} min` : `${hours} h ${minutes} min`;
}

function limitsText(pair) {
    return `${pair.start}–${pair.stop} %`;
}

class CinnabatApplet extends Applet.IconApplet {
    constructor(metadata, orientation, panelHeight, instanceId) {
        super(orientation, panelHeight, instanceId);
        this._appletDirectory = metadata.path ?? GLib.build_filenamev([
            GLib.get_user_data_dir(), 'cinnamon', 'applets', metadata.uuid,
        ]);
        this._profiles = { activeId: null, profiles: [] };
        this._items = new Map();
        this.set_applet_icon_symbolic_name('thunderbolt-symbolic');
        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(this, orientation);
        this.menuManager.addMenu(this.menu);
        this._store = new ProfileStore(this._appletDirectory);
        try {
            this._controller = new PowerController(() => {
                this._render();
                this._reconcileProfile();
            });
        } catch (error) {
            this._powerError = `Der Systembus ist nicht verfügbar. ${error.message}`;
        }
        this._loadProfiles(false);
        this._store.watch(() => this._loadProfiles(true));
        this._controller?.start(this._activeProfile());
    }

    _activeProfile() {
        return this._profiles.profiles.find(profile => profile.id === this._profiles.activeId) ?? null;
    }

    _loadProfiles(reconcile) {
        if (this._removed)
            return;
        try {
            const previous = JSON.stringify(this._activeProfile());
            const next = this._store.load();
            const rebuild = !this._statusItem ||
                JSON.stringify(next.profiles) !== JSON.stringify(this._profiles.profiles);
            this._profiles = next;
            this._storeError = null;
            if (rebuild)
                this._buildMenu();
            if (this._controller) {
                const profile = this._activeProfile();
                this._controller.profile = this._selectionError ? null : profile;
                if (reconcile && !this._selectionError && previous !== JSON.stringify(profile))
                    this._pendingReconcile = true;
                this._reconcileProfile();
            }
        } catch (error) {
            this._storeError = error.message;
            if (this._controller)
                this._controller.profile = null;
            if (!this._statusItem)
                this._buildMenu();
        }
        this._render();
    }

    _reconcileProfile() {
        const controller = this._controller;
        if (!this._pendingReconcile || this._selectionError || !controller || controller.busy ||
            this._handlingSelection || this._removed)
            return;
        this._pendingReconcile = false;
        if (!controller.state?.override)
            controller.apply(this._activeProfile() ? 'profile' : 'default');
    }

    _buildMenu() {
        this.menu.removeAll();
        this._items.clear();
        this._statusItem = new PopupMenu.PopupMenuItem('', { reactive: false });
        this._statusItem.label.add_style_class_name('cinnabat-status');
        this._statusItem.label.clutter_text.line_wrap = true;
        this._statusItem.label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this.menu.addMenuItem(this._statusItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        for (const profile of this._profiles.profiles) {
            const item = new PopupMenu.PopupMenuItem(profile.name);
            item.connect('activate', () => this._choose('profile', profile.id));
            this._items.set(profile.id, item);
            this.menu.addMenuItem(item);
        }
        if (this._items.size)
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._fullItem = new PopupMenu.PopupMenuItem('Load to 100%');
        this._fullItem.connect('activate', () => this._choose('full'));
        this.menu.addMenuItem(this._fullItem);
        this._defaultItem = new PopupMenu.PopupMenuItem('System Default');
        this._defaultItem.connect('activate', () => this._choose('default'));
        this.menu.addMenuItem(this._defaultItem);
        const settings = new PopupMenu.PopupMenuItem('Einstellungen');
        settings.connect('activate', () => this._openSettings());
        this.menu.addMenuItem(settings);
    }

    async _choose(action, id = null) {
        if (this._removed || !this._controller || this._controller.busy || this._handlingSelection)
            return;
        this._handlingSelection = true;
        this._settingsError = null;
        try {
            if (action === 'profile') {
                const requested = this._profiles.profiles.find(profile => profile.id === id);
                if (!requested)
                    return;
                if (!await this._controller.apply(action, requested) || this._removed)
                    return;
                try {
                    this._store.setActive(id, requested);
                    this._releasedWithStoreError = false;
                    this._selectionError = null;
                    this._loadProfiles(false);
                    if (this._storeError || this._profiles.activeId !== id)
                        throw new Error(this._storeError ?? 'Die gespeicherte Auswahl konnte nicht bestätigt werden.');
                    const active = this._activeProfile();
                    this._controller.profile = active;
                    if (['start', 'stop', 'enabled', 'matchPowerSaver'].some(key => active[key] !== requested[key]))
                        this._pendingReconcile = true;
                } catch (error) {
                    this._controller.profile = null;
                    this._selectionError = `Die Grenzen von „${requested.name}“ sind wirksam. Die bisherige Profilauswahl bleibt gespeichert. ${error.message}`;
                }
                return;
            }
            const accepted = await this._controller.apply(action);
            if (!this._removed && action === 'default' && accepted && !this._controller.state) {
                this._selectionError = null;
                this._controller.profile = null;
                try {
                    this._store.setActive(null);
                    this._releasedWithStoreError = false;
                    this._loadProfiles(false);
                } catch (error) {
                    this._releasedWithStoreError = true;
                    this._storeError = `Ladesteuerung zurückgegeben. Profilauswahl konnte nicht gespeichert werden. ${error.message}`;
                }
            }
        } catch (error) {
            this._storeError = error.message;
        } finally {
            this._handlingSelection = false;
            if (!this._removed) {
                this._render();
                this._reconcileProfile();
            }
        }
    }

    _openSettings() {
        try {
            const file = GLib.build_filenamev([this._appletDirectory, 'settings.py']);
            const child = Gio.Subprocess.new(['/usr/bin/python3', file], Gio.SubprocessFlags.NONE);
            this._settingsError = null;
            child.wait_check_async(null, (process, result) => {
                try {
                    process.wait_check_finish(result);
                } catch (error) {
                    if (!this._removed) {
                        this._settingsError = `Einstellungen konnten nicht geöffnet werden. ${error.message}`;
                        this._render();
                    }
                }
            });
        } catch (error) {
            this._settingsError = `Einstellungen konnten nicht geöffnet werden. ${error.message}`;
            this._render();
        }
    }

    _render() {
        const profile = this._releasedWithStoreError ? null : this._activeProfile();
        const controller = this._controller;
        const snapshot = controller?.snapshot ?? {};
        const battery = snapshot.battery;
        const override = controller?.state?.override;
        let desired = null;
        let profileIssue = null;
        if (profile) {
            try {
                desired = profileTarget(profile, snapshot.profile);
            } catch (error) {
                profileIssue = error.message;
            }
        }
        const profileState = profile ? (
            profile.enabled ? `${limitsText(profile)}${profile.matchPowerSaver ? ' im Energiesparmodus' : ''}`
                : 'Ladegrenzen deaktiviert'
        ) : null;
        const selected = profile ? `${profile.name} (${profileState})` : 'System Default';
        let live = battery?.raw ? `Wirksame Ladegrenzen ${limitsText(battery.raw)}` :
            'Wirksame Ladegrenzen unbekannt';
        if (!battery?.raw && battery?.owner && battery?.preset)
            live = `UPower meldet aktive Ladegrenzen ${limitsText(battery.preset)}`;
        const status = [
            this._settingsError, this._storeError, this._selectionError, this._powerError,
            controller?.error, controller?.readError, controller?.issue, profileIssue,
        ].filter((line, index, lines) => line && lines.indexOf(line) === index);
        if (controller?.busy)
            status.unshift('Ladegrenzen werden abgeglichen.');
        const actual = battery?.raw ?? (battery?.owner === true ? battery.preset : null);
        if (desired && actual && !override && !controller?.busy &&
            (desired.start !== actual.start || desired.stop !== actual.stop))
            status.push('Die ausgewählte Profilregel ist nicht wirksam. Zur Wiederholung das Profil erneut wählen.');
        const charge = `Akku ${percentText(snapshot.percentage)}`;
        const notChargingOnAC = snapshot.onAC === true &&
            (snapshot.state === 4 || snapshot.state === 5);
        let chargeState = STATE_LABELS[snapshot.state] ?? 'Zustand unbekannt';
        if (notChargingOnAC)
            chargeState = 'lädt nicht – AC Power';
        else if (snapshot.onAC === true && snapshot.state === 2)
            chargeState = 'entlädt – AC Power';
        if (desired && battery?.raw && desired.start === battery.raw.start &&
            desired.stop === battery.raw.stop && desired.stop < 100 &&
            !override && !controller.busy && !controller.readError && !controller.issue &&
            !this._selectionError && snapshot.onAC === true &&
            Number.isFinite(snapshot.percentage) && snapshot.percentage > desired.stop &&
            snapshot.percentage <= 100) {
            if (notChargingOnAC)
                chargeState += ` (über der Ladegrenze von ${desired.stop} %)`;
            else if (snapshot.state === 1)
                chargeState = `lädt trotz Ladegrenze von ${desired.stop} %`;
        }
        const heading = override ? `Load to 100% · danach ${selected}` : selected;
        const chargeLine = `${charge} · ${chargeState}`;
        const tooltip = [
            heading, live, chargeLine,
            `Akku-Gesundheit ${battery?.capacity > 0 ? percentText(battery.capacity) : 'unbekannt'}`,
            `Systemlaufzeit ${uptimeText(snapshot.uptime)}`,
            ...status,
        ];
        this.set_applet_tooltip(tooltip.join('\n'));
        if (!this._statusItem)
            return;
        this._statusItem.label.set_text([heading, live, chargeLine, ...status].join('\n'));
        for (const [id, item] of this._items) {
            item.setOrnament(PopupMenu.OrnamentType.DOT, profile?.id === id);
            item.setSensitive(Boolean(controller) && !controller.busy && !this._storeError);
        }
        this._fullItem.setSensitive(Boolean(controller) && !controller.busy && !controller.issue);
        this._defaultItem.setOrnament(PopupMenu.OrnamentType.DOT, !profile && !override);
        this._defaultItem.setSensitive(Boolean(controller) && !controller.busy);
    }

    on_applet_clicked() {
        if (this._removed)
            return;
        this._controller?.refresh();
        this.menu.toggle();
    }

    on_applet_removed_from_panel() {
        if (this._removed)
            return;
        this._removed = true;
        this._controller?.destroy();
        this._store.destroy();
        this.menu.destroy();
    }
}

function main(metadata, orientation, panelHeight, instanceId) {
    return new CinnabatApplet(metadata, orientation, panelHeight, instanceId);
}
