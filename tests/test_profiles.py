import json
import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path


APPLET = Path(__file__).parents[1] / "applet" / "cinnabat@H234598"
SETTINGS = APPLET / "settings.py"
SPEC = importlib.util.spec_from_file_location("cinnabat_settings", SETTINGS)
SETTINGS_MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SETTINGS_MODULE)


class ProfileStoreTests(unittest.TestCase):
    def setUp(self):
        scratch = Path(__file__).parents[2] / ".hive" / "tmp" / "cinnabat-native" / "profiles-tests"
        scratch.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = Path(tempfile.mkdtemp(prefix="run-", dir=scratch))
        self.addCleanup(lambda: __import__("shutil").rmtree(path))
        self.temp_path = path
        self.env = os.environ.copy()
        self.env["XDG_CONFIG_HOME"] = str(path)

    def run_writer(self, value):
        return subprocess.run(["python3", str(SETTINGS), "--set-active", value],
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
        result = self.run_writer("standard")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.state()["activeId"], "standard")
        result = self.run_writer("")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIsNone(self.state()["activeId"])

    def test_unknown_profile_does_not_change_state(self):
        self.assertEqual(self.run_writer("standard").returncode, 0)
        before = self.state()
        result = self.run_writer("missing")
        self.assertNotEqual(result.returncode, 0)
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


if __name__ == "__main__":
    unittest.main()
