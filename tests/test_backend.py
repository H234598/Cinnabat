import importlib.machinery
import importlib.util
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


path = Path(__file__).resolve().parents[1] / "backend" / "cinnabat-thresholds"
loader = importlib.machinery.SourceFileLoader("thresholds", str(path))
spec = importlib.util.spec_from_loader(loader.name, loader)
thresholds = importlib.util.module_from_spec(spec)
loader.exec_module(thresholds)


class TransactionTests(unittest.TestCase):
    def setUp(self):
        self.live = [20, 40]
        self.steps = []

    def read(self):
        return tuple(self.live)

    def write(self, index, value):
        self.steps.append((index, value))
        self.live[index] = value
        self.assertLess(*self.live)

    def test_raise_end_before_start(self):
        self.assertEqual(thresholds.update_pair(self.read, self.write, (20, 40), (70, 80)), (70, 80))
        self.assertEqual(self.steps, [(1, 80), (0, 70)])

    def test_lower_start_before_end(self):
        self.live = [70, 80]
        thresholds.update_pair(self.read, self.write, (70, 80), (20, 40))
        self.assertEqual(self.steps, [(0, 20), (1, 40)])

    def test_refuse_external_change(self):
        with self.assertRaisesRegex(thresholds.ThresholdError, "changed externally"):
            thresholds.update_pair(self.read, self.write, (21, 40), (70, 80))
        self.assertEqual(self.steps, [])

    def test_roll_back_mid_write_failure(self):
        def fail_second(index, value):
            if (index, value) == (0, 70):
                raise OSError("test failure")
            self.write(index, value)

        with self.assertRaisesRegex(thresholds.ThresholdError, "Previous thresholds restored"):
            thresholds.update_pair(self.read, fail_second, (20, 40), (70, 80))
        self.assertEqual(self.live, [20, 40])
        self.assertEqual(self.steps, [(1, 80), (1, 40)])

    def test_report_rollback_failure(self):
        def fail_writes(index, value):
            if (index, value) != (1, 80):
                raise OSError("test failure")
            self.write(index, value)

        with self.assertRaisesRegex(thresholds.ThresholdError, "could not be restored"):
            thresholds.update_pair(self.read, fail_writes, (20, 40), (70, 80))
        self.assertEqual(self.live, [20, 80])

    def test_detect_driver_ignoring_write(self):
        with self.assertRaisesRegex(thresholds.ThresholdError, "driver did not apply"):
            thresholds.update_pair(self.read, lambda index, value: None, (20, 40), (70, 80))

    def test_refuse_unexpected_driver_write(self):
        def changed_pair(index, value):
            self.live[:] = [19, 97]

        with self.assertRaisesRegex(thresholds.ThresholdError, "last confirmed state"):
            thresholds.update_pair(self.read, changed_pair, (20, 40), (70, 80))
        self.assertEqual(self.live, [19, 97])

    def test_never_rolls_back_unconfirmed_second_write_even_if_it_equals_target(self):
        def interference(index, value):
            if index == 0:
                self.live[0] = 70
                raise OSError("the second register changed without confirmation")
            self.write(index, value)

        with self.assertRaisesRegex(thresholds.ThresholdError, "last confirmed state"):
            thresholds.update_pair(self.read, interference, (20, 40), (70, 80))
        self.assertEqual(self.live, [70, 80])
        self.assertEqual(self.steps, [(1, 80)])

    def test_ownership_loss_stops_the_write_and_rollback(self):
        def verify():
            if self.steps:
                raise thresholds.ThresholdError("UPower took ownership")

        with self.assertRaisesRegex(thresholds.ThresholdError, "could not be restored"):
            thresholds.update_pair(self.read, self.write, (20, 40), (70, 80), verify)
        self.assertEqual(self.live, [20, 80])
        self.assertEqual(self.steps, [(1, 80)])

    def test_invalid_args_cannot_enter_writer(self):
        with patch.object(thresholds, "write_battery") as writer:
            identity = [":1.2", "b" * 64]
            for args in (["../BAT1", *identity, "0", "100", "40", "80"],
                         ["BAT1", *identity, "0", "100", "100", "80"],
                         ["BAT1", *identity, "0", "100", "00", "80"],
                         ["BAT1", *identity, "0", "100", "40", "101"],
                         ["BAT1", "org.freedesktop.UPower", identity[1], "0", "100", "40", "80"],
                         ["BAT1", identity[0], "wrong", "0", "100", "40", "80"]):
                with self.subTest(args=args), self.assertRaises(thresholds.ThresholdError):
                    thresholds.main(args)
            writer.assert_not_called()

    def test_reject_battery_without_verifiable_serial(self):
        for serial in ("", "  ", None, 123):
            battery = {
                "Type": 2, "PowerSupply": True, "IsPresent": True, "IsRechargeable": True,
                "NativePath": "BAT1", "Serial": serial, "ChargeThresholdEnabled": False,
            }
            bus = Mock()
            bus.call_sync.side_effect = [
                Mock(unpack=lambda: (":1.2",)),
                Mock(unpack=lambda: (["/org/freedesktop/UPower/devices/battery_BAT1"],)),
                Mock(unpack=lambda: (battery,)),
            ]
            repository = SimpleNamespace(
                Gio=SimpleNamespace(
                    bus_get_sync=lambda *_: bus, BusType=SimpleNamespace(SYSTEM=0),
                    DBusCallFlags=SimpleNamespace(NO_AUTO_START=1),
                ),
                GLib=SimpleNamespace(Variant=lambda signature, values: values),
            )
            gi = SimpleNamespace(repository=repository)
            with self.subTest(serial=serial), patch.dict(sys.modules, {"gi": gi, "gi.repository": repository}):
                with self.assertRaisesRegex(thresholds.ThresholdError, "no verifiable serial"):
                    thresholds.verify_upower_target("BAT1", None, ":1.2")
                self.assertEqual(bus.call_sync.call_count, 3)

    def test_sysfs_attribute_rejects_symlink_before_reading(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder / "attribute").symlink_to("/dev/null")
            directory = thresholds.os.open(folder, thresholds.os.O_RDONLY)
            try:
                with self.assertRaises(OSError):
                    thresholds.open_attribute(directory, "attribute")
            finally:
                thresholds.os.close(directory)


if __name__ == "__main__":
    unittest.main()
