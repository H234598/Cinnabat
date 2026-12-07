import json
import importlib.util
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


APPLET = Path(__file__).parents[1] / "applet" / "cinnabat@H234598"
SETTINGS = APPLET / "settings.py"
STANDARD_RULE = {"start": 75, "stop": 80, "enabled": True, "matchPowerSaver": False}
SPEC = importlib.util.spec_from_file_location("cinnabat_settings", SETTINGS)
SETTINGS_MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SETTINGS_MODULE)


class ProfileStoreTests(unittest.TestCase):
    def setUp(self):
        default_scratch = Path(__file__).parents[2] / ".hive" / "tmp" / "cinnabat-native" / "profiles-tests"
        scratch = Path(os.environ.get("CINNABAT_TEST_TMPDIR", default_scratch))
        scratch.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = Path(tempfile.mkdtemp(prefix="run-", dir=scratch))
        self.addCleanup(lambda: __import__("shutil").rmtree(path))
        self.temp_path = path
        self.env = os.environ.copy()
        self.env["XDG_CONFIG_HOME"] = str(path)

    def run_writer(self, value, rule=None):
        argv = ["python3", str(SETTINGS), "--set-active", value]
        if rule is not None:
            argv.append(json.dumps(rule))
        return subprocess.run(argv,
                              env=self.env, text=True, capture_output=True)

    def state(self):
        state_path = self.temp_path / "cinnabat" / "profiles.json"
        return json.loads(state_path.read_text(encoding="utf-8"))

    def test_default_is_stable_and_inactive(self):
        result = self.run_writer("")
        self.assertEqual(result.returncode, 0, result.stderr)
        state = self.state()
        self.assertEqual(state["version"], 1)
        self.assertIsNone(state["activeId"])
        self.assertEqual(state["profiles"], [{
            "id": "standard", "name": "Standard", "start": 75, "stop": 80,
            "enabled": True, "matchPowerSaver": False,
        }])
        self.assertEqual(self.state(), state)

    def test_active_selection_and_clear_are_persisted(self):
        result = self.run_writer("standard", STANDARD_RULE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.state()["activeId"], "standard")
        result = self.run_writer("")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIsNone(self.state()["activeId"])

    def test_unknown_profile_does_not_change_state(self):
        self.assertEqual(self.run_writer("standard", STANDARD_RULE).returncode, 0)
        before = self.state()
        result = self.run_writer("missing", STANDARD_RULE)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.state(), before)

    def test_selection_rejects_concurrent_changes_to_each_charge_rule_field(self):
        self.assertEqual(self.run_writer("").returncode, 0)
        path = self.temp_path / "cinnabat" / "profiles.json"
        for field, value in {"start": 60, "stop": 85, "enabled": False, "matchPowerSaver": True}.items():
            for active in (None, "standard"):
                with self.subTest(field=field, active=active):
                    state = SETTINGS_MODULE.defaults()
                    state["activeId"] = active
                    state["profiles"][0][field] = value
                    path.write_text(json.dumps(state), encoding="utf-8")
                    result = self.run_writer("standard", STANDARD_RULE)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Laderegel hat sich geändert", result.stderr)
                    self.assertEqual(self.state(), state)

    def test_renamed_profile_can_be_selected_and_reselect_does_not_replace_file(self):
        self.assertEqual(self.run_writer("").returncode, 0)
        path = self.temp_path / "cinnabat" / "profiles.json"
        state = self.state()
        state["profiles"][0]["name"] = "Renamed"
        path.write_text(json.dumps(state), encoding="utf-8")
        self.assertEqual(self.run_writer("standard", STANDARD_RULE).returncode, 0)
        self.assertEqual(self.state()["profiles"][0]["name"], "Renamed")
        inode = path.stat().st_ino
        self.assertEqual(self.run_writer("standard", STANDARD_RULE).returncode, 0)
        self.assertEqual(path.stat().st_ino, inode)

    def test_selection_requires_confirmed_rule(self):
        self.assertEqual(self.run_writer("").returncode, 0)
        before = self.state()
        self.assertNotEqual(self.run_writer("standard").returncode, 0)
        self.assertNotEqual(self.run_writer("standard", {"start": 75}).returncode, 0)
        self.assertEqual(self.state(), before)

    def test_profile_edit_preserves_concurrent_applet_selection_and_other_profile(self):
        base = {
            "version": 1, "activeId": None,
            "profiles": [{"id": "standard", "name": "Standard", "start": 75, "stop": 80,
                          "enabled": True, "matchPowerSaver": False}],
        }
        desired = json.loads(json.dumps(base))
        desired["profiles"][0]["start"] = 70
        latest = json.loads(json.dumps(base))
        latest["activeId"] = "standard"
        latest["profiles"].append({"id": "travel", "name": "Reise", "start": 60,
                                    "stop": 75, "enabled": True, "matchPowerSaver": True})

        merged = SETTINGS_MODULE.merge_profile_intents(base, desired, latest)

        self.assertEqual(merged["activeId"], "standard")
        self.assertEqual(merged["profiles"][0]["start"], 70)
        self.assertEqual([p["id"] for p in merged["profiles"]], ["standard", "travel"])

    def test_profile_deletion_clears_only_the_deleted_active_id(self):
        base = {
            "version": 1, "activeId": "standard",
            "profiles": [
                {"id": "standard", "name": "Standard", "start": 75, "stop": 80,
                 "enabled": True, "matchPowerSaver": False},
                {"id": "travel", "name": "Reise", "start": 60, "stop": 75,
                 "enabled": True, "matchPowerSaver": True},
            ],
        }
        desired = {"version": 1, "activeId": "standard", "profiles": [base["profiles"][1]]}
        latest = json.loads(json.dumps(base))

        merged = SETTINGS_MODULE.merge_profile_intents(base, desired, latest)

        self.assertIsNone(merged["activeId"])
        self.assertEqual([p["id"] for p in merged["profiles"]], ["travel"])

    def test_concurrent_threshold_edits_cannot_persist_invalid_pair(self):
        base = {
            "version": 1, "activeId": None,
            "profiles": [{"id": "standard", "name": "Standard", "start": 40, "stop": 80,
                          "enabled": True, "matchPowerSaver": False}],
        }
        desired = json.loads(json.dumps(base))
        desired["profiles"][0]["start"] = 70
        latest = json.loads(json.dumps(base))
        latest["profiles"][0]["stop"] = 60

        with self.assertRaisesRegex(SETTINGS_MODULE.ProfileConflict, "parallel so geändert"):
            SETTINGS_MODULE.merge_profile_intents(base, desired, latest)

        self.assertEqual(latest["profiles"][0]["start"], 40)
        self.assertEqual(latest["profiles"][0]["stop"], 60)

    def transfer_file(self, profiles):
        path = self.temp_path / "transfer.json"
        path.write_text(json.dumps({"format": "cinnabat-profiles", "version": 1, "profiles": profiles}),
                        encoding="utf-8")
        return path

    def test_round_trip_appends_copies_without_changing_active_rule_or_journal(self):
        self.assertEqual(self.run_writer("standard", STANDARD_RULE).returncode, 0)
        path = self.temp_path / "backup.json"
        store = self.temp_path / "cinnabat"
        journal = store / "threshold-state.json"
        journal.write_text('{"device":"local-only"}', encoding="utf-8")
        before = self.state()
        before["profiles"][0]["name"] = "Prüfprofil"
        (store / "profiles.json").write_text(json.dumps(before), encoding="utf-8")
        with patch.dict(os.environ, self.env):
            self.assertEqual(SETTINGS_MODULE.export_profiles(path), (1, None))
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), {
                "format": "cinnabat-profiles", "version": 1,
                "profiles": [{"name": "Prüfprofil", **STANDARD_RULE}],
            })
            first, first_warning = SETTINGS_MODULE.import_profiles(path)
            second, second_warning = SETTINGS_MODULE.import_profiles(path)
        self.assertIsNone(first_warning)
        self.assertIsNone(second_warning)
        after = self.state()
        self.assertEqual(after["activeId"], "standard")
        self.assertEqual(after["profiles"], before["profiles"] + first + second)
        self.assertEqual(len({profile["id"] for profile in after["profiles"]}), 3)
        for profile in first + second:
            self.assertEqual({key: value for key, value in profile.items() if key != "id"},
                             {"name": "Prüfprofil", **STANDARD_RULE})
        self.assertEqual(journal.read_text(encoding="utf-8"), '{"device":"local-only"}')

    def test_rejects_entire_file_if_any_profile_is_invalid(self):
        self.assertEqual(self.run_writer("standard", STANDARD_RULE).returncode, 0)
        store = self.temp_path / "cinnabat" / "profiles.json"
        before = store.read_bytes()
        valid = {"name": "Reise", **STANDARD_RULE}
        invalid = [
            dict(valid, start=80), dict(valid, start=True), dict(valid, stop=101),
            dict(valid, enabled=1), dict(valid, matchPowerSaver="true"),
            dict(valid, name="\ufeff \ufeff"), dict(valid, name="bad\0name"),
            dict(valid, name="\ud800"), dict(valid, id="standard"),
        ]
        with patch.dict(os.environ, self.env):
            for profile in invalid:
                with self.subTest(profile=profile), self.assertRaises(ValueError):
                    SETTINGS_MODULE.import_profiles(self.transfer_file([valid, profile]))
            path = self.transfer_file([valid])
            for contents in (
                path.read_bytes().replace(b'"version": 1', b'"version": true'),
                path.read_bytes().replace(b'"version": 1', b'"version": 2'),
                path.read_bytes().replace(b'"version": 1', b'"version": 2, "version": 1'),
                b'{"activeId":"standard","profiles":[],"version":1}',
                b'\xff',
                b' ' * (SETTINGS_MODULE.MAX_TRANSFER_BYTES + 1),
            ):
                path.write_bytes(contents)
                with self.subTest(contents=contents[:100]), self.assertRaises(ValueError):
                    SETTINGS_MODULE.import_profiles(path)
        self.assertEqual(store.read_bytes(), before)

    def test_empty_import_and_failed_atomic_replacement_leave_files_intact(self):
        self.assertEqual(self.run_writer("standard", STANDARD_RULE).returncode, 0)
        directory = self.temp_path / "cinnabat"
        store = directory / "profiles.json"
        original = store.read_bytes()
        export = self.temp_path / "backup.json"
        export.write_bytes(b"old backup")
        with patch.dict(os.environ, self.env):
            self.assertEqual(SETTINGS_MODULE.import_profiles(self.transfer_file([])), ([], None))
            with patch.object(SETTINGS_MODULE.os, "replace", side_effect=OSError("test failure")):
                with self.assertRaises(OSError):
                    SETTINGS_MODULE.import_profiles(self.transfer_file([{"name": "Reise", **STANDARD_RULE}]))
                with self.assertRaises(OSError):
                    SETTINGS_MODULE.export_profiles(export)
        self.assertEqual(store.read_bytes(), original)
        self.assertEqual(export.read_bytes(), b"old backup")
        self.assertEqual(list(self.temp_path.rglob(".profiles-*")), [])

    def test_directory_sync_failure_reports_visible_import_and_export(self):
        self.assertEqual(self.run_writer("standard", STANDARD_RULE).returncode, 0)
        source = self.transfer_file([{"name": "Reise", **STANDARD_RULE}])
        target = self.temp_path / "backup.json"
        fsync = os.fsync

        def fail_directory_sync(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError("directory sync failed")
            fsync(fd)

        with patch.dict(os.environ, self.env):
            with patch.object(SETTINGS_MODULE.os, "fsync", side_effect=fail_directory_sync):
                imported, import_warning = SETTINGS_MODULE.import_profiles(source)
                count, export_warning = SETTINGS_MODULE.export_profiles(target)
        self.assertIn("Dauerhafte Speicherung konnte nicht bestätigt werden", import_warning)
        self.assertIn("Dauerhafte Speicherung konnte nicht bestätigt werden", export_warning)
        self.assertEqual(self.state()["activeId"], "standard")
        self.assertEqual(self.state()["profiles"][1:], imported)
        self.assertEqual(count, 2)
        self.assertEqual([profile["name"] for profile in SETTINGS_MODULE.read_transfer(target)],
                         ["Standard", "Reise"])

    def test_file_picker_paths_cannot_replace_live_files_or_import_a_fifo(self):
        self.assertEqual(self.run_writer("standard", STANDARD_RULE).returncode, 0)
        store = self.temp_path / "cinnabat"
        alias = self.temp_path / "alias"
        alias.symlink_to(store, target_is_directory=True)
        fifo = self.temp_path / "fifo.json"
        os.mkfifo(fifo)
        with patch.dict(os.environ, self.env):
            for filename in ("profiles.json", "profiles.lock", "threshold-state.json"):
                with self.subTest(filename=filename), self.assertRaises(ValueError):
                    SETTINGS_MODULE.export_profiles(alias / filename)
            with self.assertRaises(ValueError):
                SETTINGS_MODULE.import_profiles(fifo)


if __name__ == "__main__":
    unittest.main()
