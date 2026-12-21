#!/usr/bin/env bash
# Packages a Flutter Linux release bundle as an RPM.
#
#   scripts/desktop/build-rpm.sh <bundle-dir> <version-build> <x64|arm64> <out-dir>
#
# The package uses the same /opt layout as the .deb. The app version and build
# number become RPM's Version and Release (3.0.0-10901 -> 3.0.0, 10901), so
# rpm orders a rebuild of one app version as an update.
set -euo pipefail

bundle="$1" package_version="$2" arch="$3" out="$4"
here="$(cd "$(dirname "$0")" && pwd)"
case "$arch" in
  x64) rpm_arch=x86_64 ;;
  arm64) rpm_arch=aarch64 ;;
  *) echo "::error::unknown arch $arch"; exit 1 ;;
esac
case "$package_version" in
  *-*)
    version="${package_version%-*}"
    release="${package_version##*-}"
    ;;
  *) echo "::error::package version $package_version must be <version>-<build>"; exit 1 ;;
esac
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "::error::bad app version $version"
  exit 1
}
[[ "$release" =~ ^[1-9][0-9]*$ ]] || {
  echo "::error::bad build number $release"
  exit 1
}

bundle="$(cd "$bundle" && pwd)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
top="$work/rpmbuild"
mkdir -p "$top/BUILD" "$top/BUILDROOT" "$top/RPMS" "$top/SOURCES" \
  "$top/SPECS" "$top/SRPMS"

desktop="$here/stutastic-planner.desktop"
icon="$bundle/data/app_icon.png"

# tray_manager 0.5's plugin needs libayatana at run time; 0.9 (nativeapi)
# doesn't, and GTK 3 already brings X11 and Xi.
requires="gtk3
libsecret
xdg-utils"
if [ -f "$bundle/lib/libtray_manager_plugin.so" ]; then
  requires="$requires
libayatana-appindicator-gtk3"
fi
requires_lines="$(printf '%s\n' "$requires" | sed 's/^/Requires: /')"

spec="$top/SPECS/stutastic-planner.spec"
cat > "$spec" <<SPEC
Name: stutastic-planner
Version: $version
Release: $release
Summary: Classes, deadlines and grades in one place
License: Proprietary
URL: https://docs.planner.danplace.tech
Vendor: Danish Studio Production
AutoReqProv: no
$requires_lines

%description
Stutastic Planner is a planner for university and college students.

Keep your timetable, tasks, quizzes and exams together, plan study
sessions and focus with a timer, track attendance, and follow your grades
and GPA as the semester goes.

Works offline. Sign in to sync with the Stutastic Planner apps on your
phone, tablet and the web.

%install
mkdir -p "%{buildroot}/opt/stutastic-planner" "%{buildroot}/usr/bin" \\
  "%{buildroot}/usr/share/applications" "%{buildroot}/usr/share/pixmaps" \\
  "%{buildroot}/usr/share/icons/hicolor/512x512/apps"
cp -R "$bundle/." "%{buildroot}/opt/stutastic-planner/"
printf 'rpm\\n' > "%{buildroot}/opt/stutastic-planner/package-format"
ln -s /opt/stutastic-planner/planner "%{buildroot}/usr/bin/stutastic-planner"
install -Dm644 "$desktop" "%{buildroot}/usr/share/applications/stutastic-planner.desktop"
install -Dm644 "$icon" "%{buildroot}/usr/share/icons/hicolor/512x512/apps/stutastic-planner.png"
install -Dm644 "$icon" "%{buildroot}/usr/share/pixmaps/stutastic-planner.png"

%post
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || :
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || :
fi

%postun
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || :
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || :
fi

%files
/opt/stutastic-planner
/usr/bin/stutastic-planner
/usr/share/applications/stutastic-planner.desktop
/usr/share/icons/hicolor/512x512/apps/stutastic-planner.png
/usr/share/pixmaps/stutastic-planner.png
SPEC

# The package is unsigned. Skipping the distro post-install scripts avoids
# needing a build-id toolchain on the release runner and leaves the prebuilt
# Flutter bundle untouched.
rpmbuild -bb --target "$rpm_arch" \
  --define "_topdir $top" \
  --define "_rpmdir $top/RPMS" \
  --define "_build_id_links none" \
  --define "debug_package %{nil}" \
  --define "__os_install_post %{nil}" \
  "$spec"

built="$top/RPMS/$rpm_arch/stutastic-planner-$version-$release.$rpm_arch.rpm"
[ -f "$built" ] || {
  echo "::error::rpmbuild did not produce $built"
  exit 1
}
cp "$built" "$out/stutastic-planner-$version-$release.$rpm_arch.rpm"
