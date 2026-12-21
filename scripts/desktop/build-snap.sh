#!/usr/bin/env bash
# Packages a Flutter Linux release bundle as a strictly confined Snap.
#
#   scripts/desktop/build-snap.sh <bundle-dir> <version-build> <x64|arm64> <out-dir>
#
# Snapcraft reads snap/snapcraft.yaml and snap/gui from the project directory,
# so the prebuilt Flutter bundle and those generated files are assembled in a
# temporary project and packed with --destructive-mode on the matching runner.
set -euo pipefail

bundle="$1" version="$2" arch="$3" out="$4"
app_id=com.danishstudioproduction.planner
case "$arch" in
  x64) snap_arch=amd64 ;;
  arm64) snap_arch=arm64 ;;
  *) echo "::error::unknown arch $arch"; exit 1 ;;
esac

bundle="$(cd "$bundle" && pwd)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/snap/gui" "$work/bundle"
cp -R "$bundle/." "$work/bundle/"
cp "$bundle/data/app_icon.png" "$work/snap/gui/stutastic-planner.png"

cat > "$work/snap/gui/stutastic-planner.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Stutastic Planner
Comment=Classes, deadlines and grades in one place
Exec=stutastic-planner %U
Icon=\${SNAP}/meta/gui/stutastic-planner.png
Terminal=false
Categories=Education;Office;
StartupNotify=true
StartupWMClass=$app_id
MimeType=x-scheme-handler/stutastic-planner;
DESKTOP

cat > "$work/snap/snapcraft.yaml" <<SNAP
name: stutastic-planner
version: '$version'
summary: Classes, deadlines and grades in one place
description: |
  Stutastic Planner is a planner for university and college students.

  Keep your timetable, tasks, quizzes and exams together, plan study
  sessions and focus with a timer, track attendance, and follow your grades
  and GPA as the semester goes.

  Works offline. Sign in to sync with the Stutastic Planner apps on your
  phone, tablet and the web.
base: core24
grade: stable
confinement: strict

slots:
  dbus-stutastic-planner:
    interface: dbus
    bus: session
    name: $app_id

platforms:
  $snap_arch:
    build-on: [$snap_arch]
    build-for: [$snap_arch]

apps:
  stutastic-planner:
    command: bin/stutastic-planner
    extensions: [gnome]
    slots:
      - dbus-stutastic-planner
    plugs:
      - network
      - network-bind
      - home
      - password-manager-service

parts:
  stutastic-planner:
    plugin: dump
    source: bundle
    override-build: |
      craftctl default
      mkdir -p "\$CRAFT_PART_INSTALL/opt/stutastic-planner" "\$CRAFT_PART_INSTALL/bin"
      mv "\$CRAFT_PART_INSTALL/planner" "\$CRAFT_PART_INSTALL/opt/stutastic-planner/planner"
      mv "\$CRAFT_PART_INSTALL/lib" "\$CRAFT_PART_INSTALL/opt/stutastic-planner/lib"
      mv "\$CRAFT_PART_INSTALL/data" "\$CRAFT_PART_INSTALL/opt/stutastic-planner/data"
      cat > "\$CRAFT_PART_INSTALL/bin/stutastic-planner" <<'WRAPPER'
      #!/bin/sh
      exec "\$SNAP/opt/stutastic-planner/planner" "\$@"
      WRAPPER
      chmod 755 "\$CRAFT_PART_INSTALL/bin/stutastic-planner"
SNAP

(
  cd "$work"
  snapcraft pack --destructive-mode
)

built="$(find "$work" -maxdepth 1 -name '*.snap' -print -quit)"
[ -n "$built" ] || {
  echo "::error::snapcraft did not produce a .snap"
  exit 1
}
mv "$built" "$out/stutastic-planner_${version}_${snap_arch}.snap"
