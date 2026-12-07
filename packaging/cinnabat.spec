%undefine py_auto_byte_compile
%undefine __brp_python_bytecompile

Name:           cinnabat
Version:        0.1.0
Release:        1%{?dist}
Summary:        Cinnamon applet for notebook battery charging profiles

License:        MIT
URL:            https://github.com/H234598/Cinnabat
Source0:        %{url}/archive/refs/tags/v%{version}/Cinnabat-%{version}.tar.gz
BuildArch:      noarch
Requires:       cinnamon >= 6.8
Requires:       gtk3
Requires:       python3
Requires:       python3-gobject
Requires:       upower

%description
Cinnabat shows battery status and lets the user manage charging profiles from
the Cinnamon panel. Kernel and UPower capabilities determine which charge
limits are available. Custom thresholds require the optional helper package.

%package helper
Summary:        Optional PolicyKit helper for Cinnabat charge thresholds
Requires:       %{name} = %{version}-%{release}
Requires:       polkit
Requires:       python3-gobject-base

%description helper
The helper applies custom charge thresholds on a supported internal battery
through a PolicyKit action that requires authentication by an administrator.

%prep
%autosetup -n Cinnabat-%{version}

%install
applet_dir="%{buildroot}%{_datadir}/cinnamon/applets/cinnabat@H234598"
install -d "$applet_dir"
install -m 0644 applet/cinnabat@H234598/* "$applet_dir/"
install -Dpm 0755 backend/cinnabat-thresholds "%{buildroot}%{_libexecdir}/cinnabat-thresholds"
policy="%{buildroot}%{_datadir}/polkit-1/actions/org.cinnabat.set-thresholds.policy"
install -Dpm 0644 backend/org.cinnabat.set-thresholds.policy "$policy"
sed -i 's|/usr/local/libexec/cinnabat-thresholds|%{_libexecdir}/cinnabat-thresholds|g' \
    "$applet_dir/power.js" "$policy"

%files
%license LICENSE
%doc README.md
%{_datadir}/cinnamon/applets/cinnabat@H234598/

%files helper
%license LICENSE
%{_libexecdir}/cinnabat-thresholds
%{_datadir}/polkit-1/actions/org.cinnabat.set-thresholds.policy

%changelog
* Mon Dec 07 2026 Cinnabat contributors - 0.1.0-1
- Package the applet and optional PolicyKit helper for Fedora.
