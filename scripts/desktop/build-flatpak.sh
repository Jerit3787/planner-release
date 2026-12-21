#!/usr/bin/env bash
# Packages a Flutter Linux release bundle as a single-file Flatpak bundle.
#
#   scripts/desktop/build-flatpak.sh <bundle-dir> <version-build> <x64|arm64> <out-dir>
#
# Built with flatpak-builder against the Flathub GNOME 51 runtime/SDK. The
# bundle is published as a release asset, not on Flathub; its runtime repo
# points at Flathub so installing it can fetch the matching runtime.
set -euo pipefail

bundle="$1" version="$2" arch="$3" out="$4"
here="$(cd "$(dirname "$0")" && pwd)"
app_id=com.danishstudioproduction.planner
flathub_runtime_repo=https://dl.flathub.org/repo/flathub.flatpakrepo
case "$arch" in
  x64) flatpak_arch=x86_64 ;;
  arm64) flatpak_arch=aarch64 ;;
  *) echo "::error::unknown arch $arch"; exit 1 ;;
esac

bundle="$(cd "$bundle" && pwd)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# flatpak-builder's archive source expects an archive relative to the manifest,
# and archive sources strip one leading component by default.
tar -C "$bundle" -cf "$work/bundle.tar" .
cp "$here/stutastic-planner.desktop" "$work/stutastic-planner.desktop"

manifest="$work/$app_id.yml"
cat > "$manifest" <<MANIFEST
id: $app_id
runtime: org.gnome.Platform
runtime-version: '51'
sdk: org.gnome.Sdk
command: stutastic-planner
finish-args:
  - --share=network
  - --socket=wayland
  - --socket=fallback-x11
  - --device=dri
  - --filesystem=home
  - --talk-name=org.freedesktop.Flatpak
  - --talk-name=org.freedesktop.secrets
  - --talk-name=org.freedesktop.Notifications
  - --talk-name=org.kde.StatusNotifierWatcher
modules:
  - name: stutastic-planner
    buildsystem: simple
    build-options:
      strip: false
      no-debuginfo: true
    build-commands:
      - install -d /app/stutastic-planner /app/bin /app/share/applications /app/share/icons/hicolor/512x512/apps
      - cp -R bundle/. /app/stutastic-planner/
      - ln -s ../stutastic-planner/planner /app/bin/stutastic-planner
      - sed 's/^Icon=.*/Icon=$app_id/' stutastic-planner.desktop > /app/share/applications/$app_id.desktop
      - install -Dm644 bundle/data/app_icon.png /app/share/icons/hicolor/512x512/apps/$app_id.png
    sources:
      - type: archive
        path: bundle.tar
        dest: bundle
        strip-components: 0
      - type: file
        path: stutastic-planner.desktop
MANIFEST

repo="$work/repo"
(
  cd "$work"
  # No FUSE on the hosted runners; rofiles-fuse is only a cache optimisation.
  flatpak-builder \
    --arch="$flatpak_arch" \
    --disable-rofiles-fuse \
    --force-clean \
    --repo="$repo" \
    build \
    "$app_id.yml"
  flatpak build-bundle \
    "--runtime-repo=$flathub_runtime_repo" \
    "--arch=$flatpak_arch" \
    "$repo" \
    "$out/stutastic-planner-$version-linux-$arch.flatpak" \
    "$app_id"
)
