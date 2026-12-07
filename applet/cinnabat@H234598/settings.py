#!/usr/bin/env python3
"""Cinnabat profile settings and the locked shared-state writer."""
import fcntl
import copy
import json
import os
import re
import stat
import sys
import tempfile
import uuid
from contextlib import contextmanager
from pathlib import Path

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GdkPixbuf


def config_dir():
    return Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "cinnabat"


def defaults():
    return {"version": 1, "activeId": None, "profiles": [
        {"id": "standard", "name": "Standard", "start": 75, "stop": 80,
         "enabled": True, "matchPowerSaver": False}
    ]}


def valid_profile(profile):
    return (isinstance(profile, dict) and isinstance(profile.get("id"), str)
            and isinstance(profile.get("name"), str) and profile["name"].strip()
            and type(profile.get("start")) is int and 0 <= profile["start"] <= 99
            and type(profile.get("stop")) is int and 1 <= profile["stop"] <= 100
            and profile["start"] < profile["stop"])


class ProfileConflict(ValueError):
    """A concurrent field merge conflicts with the start/stop ordering rule."""


def read_state():
    path = config_dir() / "profiles.json"
    try:
        with path.open(encoding="utf-8") as stream:
            data = json.load(stream)
    except FileNotFoundError:
        return defaults()
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("profiles"), list):
        raise ValueError("Die gespeicherten Ladeprofile haben ein unbekanntes Format.")
    profiles = []
    ids = set()
    for profile in data["profiles"]:
        if not valid_profile(profile) or profile["id"] in ids:
            raise ValueError("Die gespeicherten Ladeprofile enthalten ungültige oder doppelte Einträge.")
        ids.add(profile["id"])
        profiles.append({"id": profile["id"], "name": profile["name"].strip(),
                         "start": profile["start"], "stop": profile["stop"],
                         "enabled": profile.get("enabled") is True,
                         "matchPowerSaver": profile.get("matchPowerSaver") is True})
    active = data.get("activeId")
    if active is not None and active not in ids:
        active = None
    return {"version": 1, "activeId": active, "profiles": profiles}


def merge_profile_intents(base, desired, latest):
    """Apply this window's profile field edits to the newest locked state."""
    original = {profile["id"]: profile for profile in base["profiles"]}
    wanted = {profile["id"]: profile for profile in desired["profiles"]}
    current = {profile["id"]: dict(profile) for profile in latest["profiles"]}

    for profile_id in original.keys() - wanted.keys():
        current.pop(profile_id, None)

    for profile_id, profile in wanted.items():
        if profile_id not in original:
            current.setdefault(profile_id, dict(profile))
            continue
        before = original[profile_id]
        changed = {key: value for key, value in profile.items()
                   if key != "id" and before.get(key) != value}
        if changed and profile_id in current:
            current[profile_id].update(changed)

    merged = {"version": 1, "activeId": latest["activeId"],
              "profiles": [current[profile["id"]] for profile in desired["profiles"]
                           if profile["id"] in current]}
    # Keep profiles another settings window added while preserving this
    # window's ordering for entries it knows.
    desired_ids = {profile["id"] for profile in desired["profiles"]}
    merged["profiles"].extend(profile for profile_id, profile in current.items()
                               if profile_id not in desired_ids)
    if merged["activeId"] not in current:
        merged["activeId"] = None
    for profile in merged["profiles"]:
        if not valid_profile(profile):
            raise ProfileConflict(
                f"Das Profil „{profile.get('name', 'ohne Namen')}“ wurde parallel so geändert, "
                "dass die Startgrenze nicht mehr unter der Stoppgrenze liegt. "
                "Lade die gespeicherten Profile neu und wiederhole deine Änderung.")
    return merged


RULE_FIELD_TYPES = {"start": int, "stop": int, "enabled": bool, "matchPowerSaver": bool}
TRANSFER_FORMAT = "cinnabat-profiles"
TRANSFER_FIELDS = ("name", *RULE_FIELD_TYPES)
MAX_TRANSFER_BYTES = 1024 * 1024
BLANK_TRANSFER_NAME = re.compile(r"[\s\ufeff]*")


@contextmanager
def locked_profiles():
    directory = config_dir()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / "profiles.lock").open("a", encoding="ascii") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        yield directory / "profiles.json"


def json_bytes(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def replace_file(path, contents):
    temp_name = None
    try:
        with tempfile.NamedTemporaryFile("wb", dir=path.parent,
                                         prefix=".profiles-", delete=False) as stream:
            temp_name = stream.name
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_name, path)
        temp_name = None
        try:
            dir_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError as error:
            return f"Die Datei wurde geschrieben. Dauerhafte Speicherung konnte nicht bestätigt werden: {error}"
    finally:
        if temp_name is not None:
            Path(temp_name).unlink(missing_ok=True)


def set_active(profile_id, confirmed_rule=None):
    with locked_profiles() as path:
        state = read_state()
        if profile_id:
            profile = next((p for p in state["profiles"] if p["id"] == profile_id), None)
            if profile is None:
                raise ValueError("Das ausgewählte Ladeprofil ist nicht mehr vorhanden.")
            if (not isinstance(confirmed_rule, dict)
                    or confirmed_rule.keys() != RULE_FIELD_TYPES.keys()
                    or any(type(confirmed_rule[key]) is not field_type
                           or confirmed_rule[key] != profile[key]
                           for key, field_type in RULE_FIELD_TYPES.items())):
                raise ValueError("Die gespeicherte Laderegel hat sich geändert oder konnte nicht bestätigt werden. "
                                 "Wähle das Profil erneut.")
            if state["activeId"] == profile_id:
                return
        state["activeId"] = profile_id or None
        warning = replace_file(path, json_bytes(state))
        if warning:
            print(warning, file=sys.stderr)


def unique_json_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Die JSON-Datei enthält doppelte Feldnamen.")
    return result


def read_transfer(path):
    # Nonblocking open lets us reject a FIFO without waiting for a writer.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Wähle eine reguläre JSON-Datei.")
        contents = stream.read(MAX_TRANSFER_BYTES + 1)
    if len(contents) > MAX_TRANSFER_BYTES:
        raise ValueError("Die JSON-Datei darf höchstens 1 MiB groß sein.")
    try:
        data = json.loads(contents.decode("utf-8"), object_pairs_hook=unique_json_object)
    except (UnicodeError, json.JSONDecodeError, RecursionError) as error:
        raise ValueError("Die Datei enthält kein gültiges UTF-8-JSON.") from error
    if (not isinstance(data, dict) or data.keys() != {"format", "version", "profiles"}
            or data["format"] != TRANSFER_FORMAT
            or type(data["version"]) is not int or data["version"] != 1
            or not isinstance(data["profiles"], list)):
        raise ValueError("Die Datei hat kein unterstütztes Cinnabat-Profilformat.")

    for number, profile in enumerate(data["profiles"], start=1):
        if (not isinstance(profile, dict) or profile.keys() != set(TRANSFER_FIELDS)
                or not valid_profile(dict(profile, id=""))
                or any(type(profile[key]) is not field_type
                       for key, field_type in RULE_FIELD_TYPES.items())
                or "\0" in profile["name"] or BLANK_TRANSFER_NAME.fullmatch(profile["name"])):
            raise ValueError(f"Profil {number} enthält ungültige Einstellungen.")
        try:
            profile["name"].encode("utf-8")
        except UnicodeError as error:
            raise ValueError(f"Profil {number} enthält einen ungültigen Namen.") from error
        profile["name"] = profile["name"].strip()
    return data["profiles"]


def import_profiles(path):
    profiles = read_transfer(path)
    if not profiles:
        return [], None
    with locked_profiles() as store_path:
        state = read_state()
        used_ids = {profile["id"] for profile in state["profiles"]}
        for profile in profiles:
            profile_id = str(uuid.uuid4())
            while profile_id in used_ids:
                profile_id = str(uuid.uuid4())
            used_ids.add(profile_id)
            profile["id"] = profile_id
        state["profiles"].extend(profiles)
        warning = replace_file(store_path, json_bytes(state))
    return profiles, warning


def export_profiles(path):
    # Replacing the lock would split concurrent writers across two lock files.
    protected = ("profiles.json", "profiles.lock", "threshold-state.json")
    target = path.parent.resolve() / path.name
    if any(target == (config_dir() / name).resolve() for name in protected):
        raise ValueError("Wähle eine separate Datei für den Profilexport.")
    try:
        mode = target.lstat().st_mode
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISREG(mode):
            raise ValueError("Wähle eine reguläre Datei für den Profilexport.")

    profiles = [{key: profile[key] for key in TRANSFER_FIELDS}
                for profile in read_state()["profiles"]]
    contents = json_bytes({"format": TRANSFER_FORMAT, "version": 1, "profiles": profiles})
    if len(contents) > MAX_TRANSFER_BYTES:
        raise ValueError("Die Profile überschreiten die Exportgrenze von 1 MiB.")
    warning = replace_file(target, contents)
    return len(profiles), warning


class SettingsWindow(Gtk.Window):
    def __init__(self):
        super().__init__(title="Cinnabat – Ladeprofile")
        self.set_default_size(760, 600)
        self.set_border_width(18)
        self.state = read_state()
        self._base_state = copy.deepcopy(self.state)
        self.current_id = None
        self._building = False
        self._make_ui()
        self._refresh_list()
        if self.state["profiles"]:
            self.select_profile(self.state["profiles"][0]["id"])

    def _make_ui(self):
        root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14)
        self.add(root)
        logo_path = Path(__file__).with_name("logo.svg")
        try:
            logo = Gtk.Image.new_from_pixbuf(GdkPixbuf.Pixbuf.new_from_file_at_scale(str(logo_path), 600, 125, True))
            logo.set_halign(Gtk.Align.START)
            root.pack_start(logo, False, False, 0)
        except Exception:
            title = Gtk.Label()
            title.set_markup("<span size='xx-large' weight='bold'>Cinnabat</span>")
            title.set_halign(Gtk.Align.START)
            root.pack_start(title, False, False, 0)

        intro = Gtk.Label(label="Lege Ladeprofile an und wähle für jedes Profil eigene Ladeschwellen.")
        intro.set_xalign(0)
        root.pack_start(intro, False, False, 0)

        content = Gtk.Box(spacing=16)
        root.pack_start(content, True, True, 0)
        left = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        left.set_size_request(190, -1)
        content.pack_start(left, False, False, 0)
        self.profile_list = Gtk.ListBox()
        self.profile_list.set_selection_mode(Gtk.SelectionMode.SINGLE)
        self.profile_list.connect("row-selected", self._row_selected)
        scroller = Gtk.ScrolledWindow()
        scroller.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        scroller.add(self.profile_list)
        left.pack_start(scroller, True, True, 0)
        actions = Gtk.Box(spacing=6)
        left.pack_start(actions, False, False, 0)
        add = Gtk.Button.new_with_label("＋ Neu")
        add.connect("clicked", self._new_profile)
        actions.pack_start(add, True, True, 0)
        self.delete_button = Gtk.Button.new_with_label("Entfernen")
        self.delete_button.connect("clicked", self._delete_profile)
        actions.pack_start(self.delete_button, True, True, 0)

        right = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        self.name_entry = Gtk.Entry()
        self.name_entry.set_placeholder_text("Profilname")
        self.name_entry.connect("changed", self._save_fields)
        right.pack_start(self._field("Profilname", self.name_entry), False, False, 0)
        self.start_scale = self._scale(0, 99)
        self.start_scale.connect("value-changed", self._save_fields)
        right.pack_start(self._field("Laden beginnen bei (%)", self.start_scale), False, False, 0)
        self.stop_scale = self._scale(1, 100)
        self.stop_scale.connect("value-changed", self._save_fields)
        right.pack_start(self._field("Laden beenden bei (%)", self.stop_scale), False, False, 0)
        self.enabled_switch = Gtk.Switch()
        self.enabled_switch.set_halign(Gtk.Align.START)
        self.enabled_switch.connect("notify::active", self._save_fields)
        right.pack_start(self._field("Ladegrenzen anwenden", self.enabled_switch,
            "Wenn ausgeschaltet, hebt dieses Profil eigene Ladeschwellen auf; bis 100 % ist Laden möglich, sofern die Akku-Steuerung das unterstützt."), False, False, 0)
        self.match_switch = Gtk.Switch()
        self.match_switch.set_halign(Gtk.Align.START)
        self.match_switch.connect("notify::active", self._save_fields)
        right.pack_start(self._field("An Energiesparen koppeln", self.match_switch,
            "Bei Kopplung gelten die Grenzen nur im Energieprofil „Energiesparen“; in den übrigen Energieprofilen ist Laden bis 100 % möglich. Das Applet ändert das aktive Energieprofil nicht."), False, False, 0)
        self.message = Gtk.Label()
        self.message.set_xalign(0)
        self.message.set_line_wrap(True)
        right.pack_start(self.message, False, False, 0)
        self.reload_button = Gtk.Button.new_with_label("Gespeicherte Profile neu laden")
        self.reload_button.set_no_show_all(True)
        self.reload_button.connect("clicked", self._reload_profiles)
        self.reload_button.hide()
        right.pack_start(self.reload_button, False, False, 0)

        help_text = ("Die Startgrenze muss unter der Stoppgrenze liegen. Unterstützte Grenzwerte hängen vom Akku, "
                     "Treiber und Systemdienst ab. Gerätespezifische Grenzen kann Cinnabat hier nicht vorhersagen; "
                     "das Backend prüft sie beim Anwenden, und das Applet zeigt das Ergebnis an.\n\n"
                     "Zum vorübergehenden vollständigen Laden dient „Load to 100%“ im Applet-Menü. „System Default“ "
                     "gibt die Regelung an das System zurück. Liegt der Akku beim Absenken der Stoppgrenze bereits "
                     "darüber, kann das System das Laden stoppen; Cinnabat fordert keine aktive Entladung an.")
        help_expander = Gtk.Expander(label="Hilfe zu Ladegrenzen und Energieprofilen")
        help_label = Gtk.Label(label=help_text)
        help_label.set_xalign(0)
        help_label.set_line_wrap(True)
        help_label.set_max_width_chars(72)
        help_label.get_style_context().add_class("dim-label")
        help_expander.add(help_label)
        right.pack_start(help_expander, False, False, 0)

        right_scroller = Gtk.ScrolledWindow()
        right_scroller.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        right_scroller.set_min_content_height(0)
        right_scroller.set_max_content_height(450)
        right_scroller.set_propagate_natural_height(False)
        right_scroller.add(right)
        content.pack_start(right_scroller, True, True, 0)

        transfer_actions = Gtk.Box(spacing=8)
        root.pack_start(transfer_actions, False, False, 0)
        import_button = Gtk.Button.new_with_label("Profile importieren…")
        import_button.set_tooltip_text("Fügt Profile aus einer JSON-Datei hinzu. Die aktuelle Laderegel bleibt bestehen.")
        import_button.connect("clicked", self._transfer_profiles, Gtk.FileChooserAction.OPEN)
        transfer_actions.pack_start(import_button, False, False, 0)
        export_button = Gtk.Button.new_with_label("Profile exportieren…")
        export_button.set_tooltip_text("Speichert die Ladeprofile als portable JSON-Datei.")
        export_button.connect("clicked", self._transfer_profiles, Gtk.FileChooserAction.SAVE)
        transfer_actions.pack_start(export_button, False, False, 0)
        self.transfer_message = Gtk.Label()
        self.transfer_message.set_xalign(0)
        self.transfer_message.set_line_wrap(True)
        root.pack_start(self.transfer_message, False, False, 0)

    def _transfer_profiles(self, _button, action):
        exporting = action == Gtk.FileChooserAction.SAVE
        verb = "Exportieren" if exporting else "Importieren"
        dialog = Gtk.FileChooserDialog(
            title="Ladeprofile exportieren" if exporting else "Ladeprofile importieren",
            transient_for=self, action=action, modal=True,
        )
        dialog.add_button("Abbrechen", Gtk.ResponseType.CANCEL)
        dialog.add_button(verb, Gtk.ResponseType.ACCEPT)
        dialog.set_default_response(Gtk.ResponseType.ACCEPT)
        file_filter = Gtk.FileFilter()
        file_filter.set_name("JSON-Dateien")
        file_filter.add_pattern("*.[jJ][sS][oO][nN]")
        dialog.add_filter(file_filter)
        if exporting:
            dialog.set_current_name("cinnabat-profile.json")
            dialog.set_do_overwrite_confirmation(True)
        try:
            filename = dialog.get_filename() if dialog.run() == Gtk.ResponseType.ACCEPT else None
        finally:
            dialog.destroy()
        if filename is None:
            return

        try:
            if exporting:
                count, warning = export_profiles(Path(filename))
                message = "Ein Profil exportiert." if count == 1 else f"{count} Profile exportiert."
            else:
                imported, warning = import_profiles(Path(filename))
                count = len(imported)
                if imported:
                    self.state["profiles"].extend(imported)
                    self._base_state["profiles"].extend(copy.deepcopy(imported))
                    self._refresh_list()
                    if self.current_id is None:
                        self.select_profile(imported[0]["id"])
                    self.delete_button.set_sensitive(len(self.state["profiles"]) > 1)
                if count == 0:
                    message = "Die Datei enthält keine Profile."
                elif count == 1:
                    message = "Ein Profil hinzugefügt. Die aktuelle Laderegel bleibt bestehen."
                else:
                    message = f"{count} Profile hinzugefügt. Die aktuelle Laderegel bleibt bestehen."
            if warning:
                message += "\n" + warning
        except (OSError, ValueError, RuntimeError) as error:
            message = f"{verb} fehlgeschlagen: {error}"
        self.transfer_message.set_text(message)

    @staticmethod
    def _field(title, widget, detail=None):
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        label = Gtk.Label(label=title)
        label.set_xalign(0)
        label.get_style_context().add_class("heading")
        box.pack_start(label, False, False, 0)
        box.pack_start(widget, False, False, 0)
        if detail:
            description = Gtk.Label(label=detail)
            description.set_xalign(0)
            description.set_line_wrap(True)
            description.set_max_width_chars(72)
            description.get_style_context().add_class("dim-label")
            box.pack_start(description, False, False, 0)
        return box

    @staticmethod
    def _scale(low, high):
        scale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, low, high, 1)
        scale.set_digits(0)
        scale.set_draw_value(True)
        scale.set_hexpand(True)
        return scale

    def _refresh_list(self):
        for child in self.profile_list.get_children():
            self.profile_list.remove(child)
        for profile in self.state["profiles"]:
            row = Gtk.ListBoxRow()
            label = Gtk.Label(label=profile["name"])
            label.set_xalign(0)
            label.set_ellipsize(3)
            label.set_margin_start(8)
            label.set_margin_end(8)
            label.set_margin_top(8)
            label.set_margin_bottom(8)
            row.add(label)
            row.profile_id = profile["id"]
            self.profile_list.add(row)
        self.profile_list.show_all()

    def _row_selected(self, _list, row):
        if row:
            self.select_profile(row.profile_id)

    def select_profile(self, profile_id):
        profile = next((p for p in self.state["profiles"] if p["id"] == profile_id), None)
        if not profile:
            return
        self.current_id = profile_id
        self._building = True
        self.name_entry.set_text(profile["name"])
        self.start_scale.set_value(profile["start"])
        self.stop_scale.set_value(profile["stop"])
        self.enabled_switch.set_active(profile["enabled"])
        self.match_switch.set_active(profile["matchPowerSaver"])
        self._building = False
        self.delete_button.set_sensitive(len(self.state["profiles"]) > 1)
        self.message.set_text("")

    def _persist(self):
        # Always merge against the latest state while holding the shared lock.
        with locked_profiles() as path:
            latest = merge_profile_intents(self._base_state, self.state, read_state())
            warning = replace_file(path, json_bytes(latest))
            self.state = latest
            self._base_state = copy.deepcopy(latest)
            return warning

    def _report_save_error(self, error):
        if isinstance(error, ProfileConflict):
            self.message.set_text(str(error))
            self.reload_button.show()
        else:
            self.message.set_text("Speichern fehlgeschlagen: " + str(error))

    def _reload_profiles(self, *_args):
        try:
            selected_id = self.current_id
            self.state = read_state()
            self._base_state = copy.deepcopy(self.state)
            self.current_id = None
            self._refresh_list()
            self.reload_button.hide()
            profile_id = next((p["id"] for p in self.state["profiles"]
                               if p["id"] == selected_id), None)
            if profile_id is None and self.state["profiles"]:
                profile_id = self.state["profiles"][0]["id"]
            if profile_id:
                self.select_profile(profile_id)
            self.message.set_text("Gespeicherte Profile wurden neu geladen.")
        except (OSError, ValueError) as error:
            self.message.set_text("Profile konnten nicht neu geladen werden: " + str(error))

    def _save_fields(self, *_args):
        if self._building or not self.current_id:
            return
        profile = next((p for p in self.state["profiles"] if p["id"] == self.current_id), None)
        if not profile:
            return
        name = self.name_entry.get_text().strip()
        start, stop = int(self.start_scale.get_value()), int(self.stop_scale.get_value())
        if not name or start >= stop:
            self.message.set_text("Bitte einen Profilnamen eingeben und die Startgrenze unter der Stoppgrenze halten.")
            return
        profile.update(name=name, start=start, stop=stop,
                       enabled=self.enabled_switch.get_active(),
                       matchPowerSaver=self.match_switch.get_active())
        try:
            warning = self._persist()
            self._refresh_list()
            self.message.set_text(warning or "Gespeichert.")
        except (OSError, ValueError) as error:
            self._report_save_error(error)

    def _new_profile(self, *_args):
        profile = {"id": str(uuid.uuid4()), "name": "Neues Profil", "start": 75,
                   "stop": 80, "enabled": True, "matchPowerSaver": False}
        self.state["profiles"].append(profile)
        try:
            warning = self._persist()
            self._refresh_list()
            self.select_profile(profile["id"])
            if warning:
                self.message.set_text(warning)
        except (OSError, ValueError) as error:
            self._report_save_error(error)

    def _delete_profile(self, *_args):
        if len(self.state["profiles"]) <= 1:
            return
        old_id = self.current_id
        self.state["profiles"] = [p for p in self.state["profiles"] if p["id"] != old_id]
        if self.state["activeId"] == old_id:
            self.state["activeId"] = None
        try:
            warning = self._persist()
            self.current_id = None
            self._refresh_list()
            self.select_profile(self.state["profiles"][0]["id"])
            if warning:
                self.message.set_text(warning)
        except (OSError, ValueError) as error:
            self._report_save_error(error)


def main(argv):
    if len(argv) > 1 and argv[1] == "--set-active":
        if len(argv) == 3 and not argv[2]:
            set_active(None)
        elif len(argv) == 4 and argv[2]:
            set_active(argv[2], json.loads(argv[3]))
        else:
            raise ValueError("Die Profilauswahl erfordert eine bestätigte Laderegel.")
        return 0
    window = SettingsWindow()
    window.connect("destroy", Gtk.main_quit)
    window.show_all()
    Gtk.main()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
