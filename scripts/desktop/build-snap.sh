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

cat > "$work/snap/snapcraft.yaml.in" <<'SNAP'
name: stutastic-planner
version: '__VERSION__'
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
    name: __APP_ID__

platforms:
  __SNAP_ARCH__:
    build-on: [__SNAP_ARCH__]
    build-for: [__SNAP_ARCH__]

apps:
  stutastic-planner:
    command: bin/stutastic-planner
    extensions: [gnome]
    refresh-mode: ignore-running
    slots:
      - dbus-stutastic-planner
    plugs:
      - network
      - network-bind
      - home
      - password-manager-service
      - snapd-control

parts:
  stutastic-planner:
    plugin: dump
    source: bundle
    override-build: |
      craftctl default
      mkdir -p "$CRAFT_PART_INSTALL/opt/stutastic-planner" "$CRAFT_PART_INSTALL/bin"
      mv "$CRAFT_PART_INSTALL/planner" "$CRAFT_PART_INSTALL/opt/stutastic-planner/planner"
      mv "$CRAFT_PART_INSTALL/lib" "$CRAFT_PART_INSTALL/opt/stutastic-planner/lib"
      mv "$CRAFT_PART_INSTALL/data" "$CRAFT_PART_INSTALL/opt/stutastic-planner/data"
      cat > "$CRAFT_PART_INSTALL/bin/stutastic-planner" <<'WRAPPER'
      #!/bin/sh
      rebase() {
        old="$1"
        new="$2"
        value="$3"
        if [ -z "$old" ] || [ -z "$value" ]; then
          printf '%s' "$value"
        elif [ "$value" = "$old" ]; then
          printf '%s' "$new"
        elif [ "${value#"$old"/}" != "$value" ]; then
          printf '%s/%s' "$new" "${value#"$old"/}"
        else
          printf '%s' "$value"
        fi
      }
      bump_revision() {
        old="$1"
        new="$2"
        value="$3"
        case "$value" in
          */"$old") printf '%s/%s' "${value%/*}" "$new" ;;
          *) printf '%s' "$value" ;;
        esac
      }
      while :; do
        "$SNAP/opt/stutastic-planner/planner" "$@"
        status=$?
        [ "$status" -eq 75 ] || exit "$status"

        old_snap="$SNAP"
        old_revision="${SNAP_REVISION:-${old_snap##*/}}"
        old_user_data="${SNAP_USER_DATA:-}"
        old_home="${HOME:-}"
        old_data="${SNAP_DATA:-}"

        snap_root="${old_snap%/*}"
        if [ -z "$snap_root" ] || [ "$snap_root" = "$old_snap" ]; then
          snap_root=/snap/stutastic-planner
        fi
        current="$snap_root/current"
        new_snap=""
        if command -v readlink >/dev/null 2>&1; then
          new_snap="$(readlink -f "$current" 2>/dev/null || true)"
          if [ -z "$new_snap" ] || [ ! -x "$new_snap/bin/stutastic-planner" ]; then
            link="$(readlink "$current" 2>/dev/null || true)"
            case "$link" in
              '') new_snap="" ;;
              /*) new_snap="$link" ;;
              *) new_snap="$snap_root/$link" ;;
            esac
          fi
        fi
        new_revision="${new_snap##*/}"
        if [ -z "$new_snap" ] || [ -z "$new_revision" ] ||
           [ "$new_revision" = "$old_revision" ] ||
           [ ! -x "$new_snap/bin/stutastic-planner" ]; then
          exit 75
        fi

        new_user_data="$old_user_data"
        if [ -n "$old_user_data" ] && [ -n "$old_revision" ]; then
          new_user_data="$(bump_revision "$old_revision" "$new_revision" "$old_user_data")"
        fi
        new_home="$old_home"
        if [ -n "$old_home" ] && [ -n "$old_revision" ]; then
          new_home="$(bump_revision "$old_revision" "$new_revision" "$old_home")"
        fi
        if [ -n "$old_home" ] && [ "$old_home" = "$old_user_data" ]; then
          new_home="$new_user_data"
        fi
        new_data="$old_data"
        if [ -n "$old_data" ] && [ -n "$old_revision" ]; then
          new_data="$(bump_revision "$old_revision" "$new_revision" "$old_data")"
        fi

        if [ -n "${XDG_DATA_HOME:-}" ]; then
          XDG_DATA_HOME="$(rebase "$old_snap" "$new_snap" "$XDG_DATA_HOME")"
          XDG_DATA_HOME="$(rebase "$old_user_data" "$new_user_data" "$XDG_DATA_HOME")"
          XDG_DATA_HOME="$(rebase "$old_home" "$new_home" "$XDG_DATA_HOME")"
          export XDG_DATA_HOME
        fi
        if [ -n "${XDG_CONFIG_HOME:-}" ]; then
          XDG_CONFIG_HOME="$(rebase "$old_snap" "$new_snap" "$XDG_CONFIG_HOME")"
          XDG_CONFIG_HOME="$(rebase "$old_user_data" "$new_user_data" "$XDG_CONFIG_HOME")"
          XDG_CONFIG_HOME="$(rebase "$old_home" "$new_home" "$XDG_CONFIG_HOME")"
          export XDG_CONFIG_HOME
        fi
        if [ -n "${XDG_CACHE_HOME:-}" ]; then
          XDG_CACHE_HOME="$(rebase "$old_snap" "$new_snap" "$XDG_CACHE_HOME")"
          XDG_CACHE_HOME="$(rebase "$old_user_data" "$new_user_data" "$XDG_CACHE_HOME")"
          XDG_CACHE_HOME="$(rebase "$old_home" "$new_home" "$XDG_CACHE_HOME")"
          export XDG_CACHE_HOME
        fi
        if [ -n "${XDG_STATE_HOME:-}" ]; then
          XDG_STATE_HOME="$(rebase "$old_snap" "$new_snap" "$XDG_STATE_HOME")"
          XDG_STATE_HOME="$(rebase "$old_user_data" "$new_user_data" "$XDG_STATE_HOME")"
          XDG_STATE_HOME="$(rebase "$old_home" "$new_home" "$XDG_STATE_HOME")"
          export XDG_STATE_HOME
        fi

        SNAP="$new_snap"
        SNAP_REVISION="$new_revision"
        export SNAP SNAP_REVISION
        if [ -n "$old_user_data" ]; then
          SNAP_USER_DATA="$new_user_data"
          export SNAP_USER_DATA
        fi
        if [ -n "$old_data" ]; then
          SNAP_DATA="$new_data"
          export SNAP_DATA
        fi
        if [ -n "$old_home" ]; then
          HOME="$new_home"
          export HOME
        fi
        exec "$new_snap/bin/stutastic-planner" "$@"
      done
      WRAPPER
      chmod 755 "$CRAFT_PART_INSTALL/bin/stutastic-planner"
SNAP
sed -e "s/__VERSION__/$version/g" \
  -e "s/__SNAP_ARCH__/$snap_arch/g" \
  -e "s/__APP_ID__/$app_id/g" \
  "$work/snap/snapcraft.yaml.in" > "$work/snap/snapcraft.yaml"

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
