# Cinnabat

Cinnabat is a Cinnamon panel applet for notebook battery charging. Pick a charging profile from the lightning icon, or hover over it to see the selected profile, effective thresholds, battery level, charge state, battery health when available, and system uptime.

## Install

You need a Linux desktop running Cinnamon, Python 3 with PyGObject and GTK 3, and UPower for battery information. The kernel driver determines which charging controls are available. The applet and its profile editor can run without the privileged helper.

### Fedora 45 RPM

Download the applet RPM and `SHA256SUMS` from the [release](https://github.com/H234598/Cinnabat/releases/tag/v0.1.0). Run the checksum command in the download directory to verify the applet.

```sh
sha256sum --ignore-missing --check SHA256SUMS
sudo dnf install ./cinnabat-0.1.0-1.fc45.noarch.rpm
```

Open **System Settings → Applets** in Cinnamon, select **Cinnabat**, and add it to a panel. Cinnabat supports one instance per session. This release targets Cinnamon 6.8.

If you already installed a user copy, Cinnamon gives it priority. Select **System Default**, verify that system control has resumed, and remove the applet from the panel. Move the user copy out of the Cinnamon applet directory before adding the packaged applet. If you also installed the helper manually, remove its files using the manual removal instructions before installing the RPM helper. The profiles are kept in your configuration directory.

For custom thresholds, download the optional helper RPM from the same release, verify its checksum with the command above, and install it. Its PolicyKit action requires authentication by an administrator.

```sh
sudo dnf install ./cinnabat-helper-0.1.0-1.fc45.noarch.rpm
```

### Upgrade the Fedora RPMs

Before upgrading, select **System Default**, verify that system control has resumed, and remove Cinnabat from the panel. Download the new applet RPM and its checksum list from the release. If the optional helper is installed, also download the matching helper RPM. Verify the downloads with the release's checksum list.

Upgrade both packages in a single transaction if you use the helper. Set `applet_rpm` and `helper_rpm` to the paths of the downloaded files.

```sh
sudo dnf upgrade "${applet_rpm:?Set the path to the downloaded applet RPM}" \
  "${helper_rpm:?Set the path to the matching helper RPM}"
```

If you use the applet alone, pass only its RPM. After the upgrade, add Cinnabat to the panel again to load the updated version.

### Manual installation

If you are switching from the Fedora RPM, first select **System Default**, verify that system control has resumed, and remove Cinnabat from the panel. Uninstall the applet RPM with `sudo dnf remove cinnabat`. This also removes the optional helper RPM and its PolicyKit action if installed.

From the root of a checked-out copy of this repository, copy the applet to your user data directory.

```sh
applets_dir="${XDG_DATA_HOME:-$HOME/.local/share}/cinnamon/applets"
mkdir -p "$applets_dir"
cp -R applet/cinnabat@H234598 "$applets_dir/"
```

Open **System Settings → Applets** in Cinnamon, select **Cinnabat**, and add it to a panel. Cinnabat supports one instance per session. This release targets Cinnamon 6.8.

### Enable custom thresholds for the manual installation

Install the optional helper to apply a pair of thresholds different from the UPower preset. This step requires Python 3.9 or later with PyGObject and Gio, administrator access, and a desktop PolicyKit authentication agent. The helper is installed in a fixed, root-controlled location. If you have the Fedora helper RPM installed, switch to **System Default**, verify that system control has resumed, and remove that RPM before installing the manual helper. Both ways install the same PolicyKit action. Run these commands from a trusted copy of the release.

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

Use Cinnabat as the sole charge-limit manager for the battery. The menu marks the selected profile after its rule has been confirmed. If the hardware changed successfully but the selection could not be saved, the panel shows the observed limits and the storage error. If Cinnabat detects that thresholds changed externally while it was managing them, it reports the conflict. Thresholds can outlive the applet process or a reboot, depending on the driver and firmware. Select **System Default** and confirm restoration before removing the applet or helper.

### Transfer profiles

In the settings window, **Profile exportieren…** saves the stored charging profiles to a portable JSON file. The file contains profile names, thresholds, and the two rule switches.

On the receiving system, choose **Profile importieren…** and open that file. Cinnabat validates the entire file before adding profiles. Each import adds new copies, even when a profile already has the same name. The existing profiles and current charging rule stay in place. To apply an imported profile, select it separately in the panel menu.

## Compatibility

- UPower provides charge state and battery health when those properties are available.
- Cinnabat discovers internal power-supply batteries through the service. Custom thresholds require an unambiguous supported battery that exposes both charge threshold attributes. Drivers with only one supported threshold, no thresholds, or ambiguous battery identity may still provide telemetry and profile editing.
- Cinnabat uses the current Power Profiles D-Bus service or its legacy name. It can coexist with TuneD through `tuned-ppd` and with `power-profiles-daemon`.
- On compatible devices with both threshold registers and an inactive UPower preset, Cinnabat can apply the exact UPower preset without the helper when the observed starting thresholds are 0/100. Cinnabat verifies the registers and corresponding UPower state. If UPower was already managing the thresholds outside Cinnabat, the panel displays the system state.
- An end-threshold-only driver or firmware-only threshold mode can still report battery telemetry. The applet reports when it cannot verify two writable thresholds. It does not approximate a pair by writing one threshold.
- Batteries without a verifiable serial number remain read-only. Their telemetry and profile editing stay available.
- If the system reports no readable UPower battery, the applet keeps profile editing available and shows the missing service or battery. If the power-profile interface is unavailable, independent profiles can still be applied on supported batteries. A coupled profile holds the last confirmed settings while the power profile is unknown.

See the [UPower device interface](https://upower.freedesktop.org/docs/Device.html) and the [Linux power-supply ABI](https://www.kernel.org/doc/Documentation/ABI/testing/sysfs-class-power).

## Recover an interrupted threshold change

Start with **System Default**. Cinnabat restores an earlier pair when the battery identity and live thresholds agree with the recorded state. If an interrupted change leaves an ambiguous threshold pair or the battery identity cannot be verified after reboot, Cinnabat reports the conflict and leaves the observed values in place. A journal without a confirmed device identity also requires manual recovery.

Remove every Cinnabat instance from the Cinnamon panel and restart the computer before manually restoring thresholds or moving the journal. Removal stops polling and new operations. The restart also ends requests that had already reached the privileged helper or UPower. Keep the applet removed during recovery and inspect the live values after restarting, since firmware or system services may have reset them.

If the optional helper is installed, use its read-only inspection command with the actual Linux battery name. The inspection command reports the current UPower instance, a device token, and the two live thresholds. Keep the saved threshold journal at `${XDG_CONFIG_HOME:-$HOME/.config}/cinnabat/threshold-state.json` available when determining which values to restore. The RPM helper is at `/usr/libexec/cinnabat-thresholds`. For a manual installation, set `helper=/usr/local/libexec/cinnabat-thresholds` instead.

```sh
helper=/usr/libexec/cinnabat-thresholds
"$helper" --inspect "${battery:?Set the Linux battery name}"
```

If inspection identifies the intended battery and its settings are unmanaged by UPower, the administrator can supply the newly inspected values and the independently confirmed target pair.

```sh
pkexec --disable-internal-agent "$helper" \
  "${battery:?}" "${upower_owner:?}" "${device_token:?}" \
  "${observed_start:?}" "${observed_stop:?}" "${confirmed_start:?}" "${confirmed_stop:?}"
```

Read back the result. If it matches, move the previous journal to a backup name, then add Cinnabat to the panel again. The backup remains available for diagnosis. When inspection cannot confirm the battery or UPower owns the active limits, recover through the system tool that manages the limits. UPower’s interface does not provide an atomic compare-and-set operation.

## Remove

Select **System Default** and verify that the status shows that system control has resumed. Remove the applet in Cinnamon's Applets settings. For an RPM installation, remove the applet package. DNF also removes the helper if it is installed because the helper requires the applet.

```sh
sudo dnf remove cinnabat
```

For a manual installation, remove the files you installed.

```sh
applets_dir="${XDG_DATA_HOME:-$HOME/.local/share}/cinnamon/applets"
rm -r -- "$applets_dir/cinnabat@H234598"
```

If you installed the optional helper manually, also remove its files.

```sh
sudo rm -f -- /usr/share/polkit-1/actions/org.cinnabat.set-thresholds.policy /usr/local/libexec/cinnabat-thresholds
```

The profiles are kept under `${XDG_CONFIG_HOME:-$HOME/.config}/cinnabat` so they can be used after reinstalling.

## Rebuild the Fedora RPMs

Install `rpm-build` on Fedora 45. From the repository root, build as a regular user from the release tag.

```sh
ref=v0.1.0
topdir="$(mktemp -d)"
mkdir -p "$topdir/SOURCES" "$topdir/tmp"
git archive --format=tar.gz --prefix=Cinnabat-0.1.0/ \
  --output="$topdir/SOURCES/Cinnabat-0.1.0.tar.gz" "$ref"
git show "$ref:packaging/cinnabat.spec" > "$topdir/cinnabat.spec"
rpmbuild -ba --define "_topdir $topdir" --define "_tmppath $topdir/tmp" \
  "$topdir/cinnabat.spec"
```

The binary packages are under `$topdir/RPMS/noarch`. The source package is under `$topdir/SRPMS`.

## License

Cinnabat is distributed under the MIT license. See [LICENSE](LICENSE). The menu and applet lifecycle follow patterns from [codex-history-dispatcher](https://github.com/H234598/codex-history-dispatcher), an MIT-licensed project by H234598. The settings header uses the layout as a reference from [speed-of-cinnamon](https://github.com/H234598/speed-of-cinnamon), also MIT-licensed. Cinnabat’s logo and settings code were created for this project.
