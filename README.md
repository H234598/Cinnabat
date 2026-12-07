# Cinnabat

Cinnabat is a Cinnamon panel applet for notebook battery charging. Pick a charging profile from the lightning icon, or hover over it to see the selected profile, effective thresholds, battery level, charge state, battery health when available, and system uptime.

## Install

You need a Linux desktop running Cinnamon, Python 3 with PyGObject and GTK 3, and UPower for battery information. The kernel driver determines which charging controls are available. The applet and its profile editor can run without the privileged helper.

From the root of a checked-out copy of this repository, copy the applet to your user data directory.

```sh
applets_dir="${XDG_DATA_HOME:-$HOME/.local/share}/cinnamon/applets"
mkdir -p "$applets_dir"
cp -R applet/cinnabat@H234598 "$applets_dir/"
```

Open **System Settings → Applets** in Cinnamon, select **Cinnabat**, and add it to a panel. Cinnabat supports one instance per session. This release targets Cinnamon 6.8.

### Enable custom thresholds

Install the optional helper to apply a pair of thresholds different from the UPower preset. This step requires Python 3 with PyGObject and Gio, administrator access, and a desktop PolicyKit authentication agent. The helper is installed in a fixed, root-controlled location. Run these commands from a trusted copy of the release.

```sh
sudo install -D -o root -g root -m 0755 backend/cinnabat-thresholds /usr/local/libexec/cinnabat-thresholds
sudo install -D -o root -g root -m 0644 backend/org.cinnabat.set-thresholds.policy /usr/share/polkit-1/actions/org.cinnabat.set-thresholds.policy
```

The desktop may request administrator authentication when Cinnabat needs to change charge thresholds. The helper accepts a battery identifier and two threshold pairs, verifies the supported kernel attributes and the expected current values, and verifies the result. The applet shows failures and the effective state. Follow your distribution's normal rules for installing local privileged software.

## Use profiles

Open **Einstellungen** (Settings) from the panel menu. Add a profile, give it a name, and choose where charging may begin and where it stops. The supplied profile uses 75% and 80% and starts unselected. For example, a start threshold of 60% and a stop threshold of 80% allow the battery to charge to 80% once charging starts below 60%. The driver may apply hardware-specific constraints or rounding. Setting a lower stop threshold does not actively discharge a battery that is already above it.

- **Enable charging limits** turns the thresholds for that profile on or off.
- **Only in Power Saver** applies the thresholds while the system power profile is Power Saver. Cinnabat allows charging to 100% in the other power modes and keeps the selected power mode intact. The status shows when a compatible power profile service cannot be read.
- **Load to 100%** temporarily allows a full charge. The previous charging profile resumes when a full battery is confirmed on external power. Selecting a profile or **System Default** also ends the temporary override.
- **System Default** returns control to the system. Cinnabat restores the previously recorded threshold pair, or disables the UPower preset that Cinnabat itself enabled. The applet checks the observed values before returning control.

When another program manages charge thresholds, settle which program should control them before selecting a Cinnabat profile. If Cinnabat detects that thresholds changed externally while it was managing them, it reports the conflict. Thresholds can outlive the applet process or a reboot, depending on the driver and firmware. Select **System Default** and confirm restoration before removing the applet or helper.

## Compatibility

- UPower provides charge state and battery health when those properties are available.
- Cinnabat discovers internal power-supply batteries through the service. Custom thresholds require an unambiguous supported battery that exposes both charge threshold attributes. Drivers with only one supported threshold, no thresholds, or ambiguous battery identity may still provide telemetry and profile editing.
- Cinnabat uses the current Power Profiles D-Bus service or its legacy name. It can coexist with TuneD through `tuned-ppd` and with `power-profiles-daemon`.
- On compatible devices with both threshold registers and an inactive UPower preset, Cinnabat can apply the exact UPower preset without the helper when the observed starting thresholds are 0/100. Cinnabat verifies the registers and corresponding UPower state. If UPower was already managing the thresholds outside Cinnabat, the panel displays the system state.
- On devices with unsupported hardware or missing authorization, the panel describes which controls are unavailable.

See the [UPower device interface](https://upower.freedesktop.org/docs/Device.html) and the [Linux power-supply ABI](https://www.kernel.org/doc/Documentation/ABI/testing/sysfs-class-power).

## Remove

Select **System Default** and verify that the status shows that system control has resumed. Remove the applet in Cinnamon's Applets settings, then remove the files you installed.

```sh
applets_dir="${XDG_DATA_HOME:-$HOME/.local/share}/cinnamon/applets"
rm -r -- "$applets_dir/cinnabat@H234598"
sudo rm -f -- /usr/share/polkit-1/actions/org.cinnabat.set-thresholds.policy /usr/local/libexec/cinnabat-thresholds
```

The last command applies if you installed the optional helper. The profiles are kept under `${XDG_CONFIG_HOME:-$HOME/.config}/cinnabat` so they can be used after reinstalling.

## License

Cinnabat is distributed under the MIT license. See [LICENSE](LICENSE). The menu and applet lifecycle follow patterns from [codex-history-dispatcher](https://github.com/H234598/codex-history-dispatcher), an MIT-licensed project by H234598.
