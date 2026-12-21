#!/usr/bin/env bash
# Packages a Flutter Linux release bundle as a .deb.
#
#   scripts/desktop/build-deb.sh <bundle-dir> <version> <x64|arm64> <out-dir>
#
# Named stutastic-planner, not student-planner: that is the old Tauri app's
# package, and taking its name would uninstall it before its users have moved
# their data over.
set -euo pipefail

bundle="$1" version="$2" arch="$3" out="$4"
here="$(cd "$(dirname "$0")" && pwd)"
case "$arch" in
  x64) deb_arch=amd64 ;;
  arm64) deb_arch=arm64 ;;
  *) echo "::error::unknown arch $arch"; exit 1 ;;
esac

root="$(mktemp -d)/stutastic-planner"
mkdir -p "$root/DEBIAN" "$root/opt/stutastic-planner" "$root/usr/bin" \
  "$root/usr/share/applications" "$root/usr/share/pixmaps" \
  "$root/usr/share/icons/hicolor/512x512/apps" "$out"
cp -R "$bundle/." "$root/opt/stutastic-planner/"
printf 'deb\n' > "$root/opt/stutastic-planner/package-format"
ln -s /opt/stutastic-planner/planner "$root/usr/bin/stutastic-planner"
cp "$here/stutastic-planner.desktop" "$root/usr/share/applications/"
# The icon theme is where menus look (Cinnamon showed a generic icon with
# only the pixmaps copy); pixmaps stays for older launchers.
cp "$bundle/data/app_icon.png" "$root/usr/share/icons/hicolor/512x512/apps/stutastic-planner.png"
cp "$bundle/data/app_icon.png" "$root/usr/share/pixmaps/stutastic-planner.png"

size="$(du -sk "$root" | cut -f1)"
# tray_manager 0.5's plugin needs libayatana at run time; 0.9 (nativeapi)
# doesn't, and GTK 3 already brings X11 and Xi.
depends='libgtk-3-0 | libgtk-3-0t64, libsecret-1-0'
if [ -f "$bundle/lib/libtray_manager_plugin.so" ]; then
  depends="$depends, libayatana-appindicator3-1"
fi
cat > "$root/DEBIAN/control" <<CONTROL
Package: stutastic-planner
Version: $version
Section: education
Priority: optional
Architecture: $deb_arch
Installed-Size: $size
Depends: $depends
Maintainer: Danish Studio Production
Homepage: https://docs.planner.danplace.tech
Description: Classes, deadlines and grades in one place
 Stutastic Planner is a planner for university and college students.
 .
 Keep your timetable, tasks, quizzes and exams together, plan study
 sessions and focus with a timer, track attendance, and follow your grades
 and GPA as the semester goes.
 .
 Works offline. Sign in to sync with the Stutastic Planner apps on your
 phone, tablet and the web.
CONTROL

# Registers the .desktop entry's stutastic-planner:// handler, which brings
# sign-in back from the browser, and refreshes the icon theme's cache so the
# menu shows the icon straight away.
for script in postinst postrm; do
  cat > "$root/DEBIAN/$script" <<'SCRIPT'
#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
SCRIPT
  chmod 755 "$root/DEBIAN/$script"
done

dpkg-deb --root-owner-group --build "$root" \
  "$out/stutastic-planner_${version}_${deb_arch}.deb"
