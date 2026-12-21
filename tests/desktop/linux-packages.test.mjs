import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The Linux desktop app ships as AppImage, .deb, .rpm, Flatpak and Snap
// packages (linux packages design, 2026-12-21). The packaging scripts run on
// the Linux release runners; these tests exercise their generated metadata
// and stub the packaging tools so the naming and marker contract is checked
// on every host.
const desktopDir = fileURLToPath(new URL('../../scripts/desktop/', import.meta.url));
const workflowPath = fileURLToPath(new URL('../../.github/workflows/desktop.yml', import.meta.url));
const packageVersion = '3.0.0-10901';
const appId = 'com.danishstudioproduction.planner';
const flathubRuntimeRepo = 'https://dl.flathub.org/repo/flathub.flatpakrepo';

function makeBundle(root, { oldTrayPlugin = false } = {}) {
  mkdirSync(join(root, 'lib'), { recursive: true });
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'planner'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(root, 'planner'), 0o755);
  writeFileSync(join(root, 'lib', 'libapp.so'), 'app');
  writeFileSync(join(root, 'data', 'app_icon.png'), 'PNG');
  if (oldTrayPlugin) {
    writeFileSync(join(root, 'lib', 'libtray_manager_plugin.so'), 'tray');
  }
  return root;
}

function writeStub(binDir, name, body) {
  const path = join(binDir, name);
  writeFileSync(path, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'linux-package-'));
  const binDir = join(root, 'bin');
  const capture = join(root, 'capture');
  const out = join(root, 'out');
  mkdirSync(binDir);
  mkdirSync(capture);
  mkdirSync(out);
  return { root, binDir, capture, out };
}

function runScript(name, args, { binDir, capture, env = {} }) {
  return spawnSync('bash', [join(desktopDir, name), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      TEST_CAPTURE: capture,
      ...env,
    },
  });
}

function assertOk(result, name) {
  assert.equal(result.status, 0, `${name} failed:\n${result.stdout}\n${result.stderr}`);
}

function snapWrapperFromBuild() {
  const { root, binDir, capture, out } = setup();
  const bundle = makeBundle(join(root, 'bundle'));
  writeStub(binDir, 'snapcraft', `
[ -f snap/snapcraft.yaml ]
cp snap/snapcraft.yaml "$TEST_CAPTURE/snapcraft.yaml"
version="$(awk -F"'" '/^version: / { print $2; exit }' snap/snapcraft.yaml)"
arch="$(awk '/^  amd64:$/ { print "amd64"; exit }' snap/snapcraft.yaml)"
[ -n "$version" ] && [ -n "$arch" ]
printf 'fake snap' > "stutastic-planner_\${version}_\${arch}.snap"
`);
  const result = runScript('build-snap.sh', [bundle, packageVersion, 'x64', out], { binDir, capture });
  assertOk(result, 'build-snap.sh');
  const parsed = spawnSync(
    'ruby',
    [
      '-e',
      'require "yaml"; print YAML.load_file(ARGV.fetch(0)).fetch("parts").fetch("stutastic-planner").fetch("override-build")',
      join(capture, 'snapcraft.yaml'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(parsed.status, 0, parsed.stderr);
  const match = parsed.stdout.match(
    /cat > "\$CRAFT_PART_INSTALL\/bin\/stutastic-planner" <<'WRAPPER'\n([\s\S]*?)\nWRAPPER/,
  );
  assert.ok(match, 'the Snap override-build does not create the launcher wrapper');
  return `${match[1]}\n`;
}

function makeSnapRevision(snapRoot, revision, wrapper, plannerBody) {
  const snapDir = join(snapRoot, revision);
  mkdirSync(join(snapDir, 'bin'), { recursive: true });
  mkdirSync(join(snapDir, 'opt', 'stutastic-planner'), { recursive: true });
  const launcher = join(snapDir, 'bin', 'stutastic-planner');
  writeFileSync(launcher, wrapper);
  chmodSync(launcher, 0o755);
  const planner = join(snapDir, 'opt', 'stutastic-planner', 'planner');
  writeFileSync(planner, `#!/bin/sh\nset -eu\n${plannerBody}\n`);
  chmodSync(planner, 0o755);
  return { snapDir, launcher, planner };
}

test('the Linux package scripts are executable bash with valid syntax', () => {
  for (const name of ['build-deb.sh', 'build-rpm.sh', 'build-flatpak.sh', 'build-snap.sh']) {
    const path = join(desktopDir, name);
    assert.equal(existsSync(path), true, `${name} is missing`);
    assert.match(readFileSync(path, 'utf8'), /^#!\/usr\/bin\/env bash\n/, name);
    assert.notEqual(statSync(path).mode & 0o111, 0, `${name} is not executable`);
    const syntax = spawnSync('bash', ['-n', path], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, `${name}: ${syntax.stderr}`);
  }
});

test('.deb packages carry the deb package-format marker', () => {
  const { root, binDir, capture, out } = setup();
  const bundle = makeBundle(join(root, 'bundle'));
  writeStub(binDir, 'dpkg-deb', `
root=""
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --build) shift; root="$1"; shift ;;
    --root-owner-group) shift ;;
    *) out="$1"; shift ;;
  esac
done
cat "$root/opt/stutastic-planner/package-format" > "$TEST_CAPTURE/deb-format"
test "$(cat "$root/opt/stutastic-planner/package-format")" = deb
test -f "$root/usr/share/applications/stutastic-planner.desktop"
mkdir -p "$(dirname "$out")"
printf 'fake deb' > "$out"
`);
  const result = runScript('build-deb.sh', [bundle, packageVersion, 'x64', out], { binDir, capture });
  assertOk(result, 'build-deb.sh');
  assert.equal(readFileSync(join(capture, 'deb-format'), 'utf8').trim(), 'deb');
  assert.equal(
    existsSync(join(out, `stutastic-planner_${packageVersion}_amd64.deb`)),
    true,
  );
});

test('.rpm packages use the deb layout, version and release, and marker', () => {
  const { root, binDir, capture, out } = setup();
  writeStub(binDir, 'rpmbuild', `
target=""
rpmdir=""
spec=""
while [ $# -gt 0 ]; do
  case "$1" in
    -bb) shift ;;
    --target) target="$2"; shift 2 ;;
    --define)
      case "$2" in
        _rpmdir\\ *) rpmdir="\${2#_rpmdir }" ;;
      esac
      shift 2
      ;;
    *) spec="$1"; shift ;;
  esac
done
cp "$spec" "$TEST_CAPTURE/rpm-build.spec"
name="$(sed -n 's/^Name: //p' "$spec" | head -1)"
version="$(sed -n 's/^Version: //p' "$spec" | head -1)"
release="$(sed -n 's/^Release: //p' "$spec" | head -1)"
[ -n "$target" ] && [ -n "$name" ] && [ -n "$version" ] && [ -n "$release" ]
mkdir -p "$rpmdir/$target"
printf 'fake rpm' > "$rpmdir/$target/$name-$version-$release.$target.rpm"
`);

  const plainBundle = makeBundle(join(root, 'plain'));
  const x64 = runScript('build-rpm.sh', [plainBundle, packageVersion, 'x64', out], { binDir, capture });
  assertOk(x64, 'build-rpm.sh x64');
  const x64Path = join(out, `stutastic-planner-${packageVersion}.x86_64.rpm`);
  assert.equal(existsSync(x64Path), true);
  const spec = readFileSync(join(capture, 'rpm-build.spec'), 'utf8');
  assert.match(spec, /^Name: stutastic-planner$/m);
  assert.match(spec, /^Version: 3\.0\.0$/m);
  assert.match(spec, /^Release: 10901$/m);
  assert.match(spec, /^Summary: Classes, deadlines and grades in one place$/m);
  assert.match(spec, /^Requires: gtk3$/m);
  assert.match(spec, /^Requires: libsecret$/m);
  assert.match(spec, /^Requires: xdg-utils$/m);
  assert.doesNotMatch(spec, /^Requires: libayatana-appindicator-gtk3$/m);
  assert.match(spec, /printf 'rpm\\n' > .*\/opt\/stutastic-planner\/package-format/);
  assert.match(spec, /\/opt\/stutastic-planner\/planner/);
  assert.match(spec, /\/usr\/bin\/stutastic-planner/);
  assert.match(spec, /\/usr\/share\/applications\/stutastic-planner\.desktop/);
  assert.match(spec, /\/usr\/share\/icons\/hicolor\/512x512\/apps\/stutastic-planner\.png/);
  assert.match(spec, /\/usr\/share\/pixmaps\/stutastic-planner\.png/);

  const oldTrayBundle = makeBundle(join(root, 'old-tray'), { oldTrayPlugin: true });
  const arm64 = runScript('build-rpm.sh', [oldTrayBundle, packageVersion, 'arm64', out], { binDir, capture });
  assertOk(arm64, 'build-rpm.sh arm64');
  assert.equal(
    existsSync(join(out, `stutastic-planner-${packageVersion}.aarch64.rpm`)),
    true,
  );
  const armSpec = readFileSync(join(capture, 'rpm-build.spec'), 'utf8');
  assert.match(armSpec, /^Requires: libayatana-appindicator-gtk3$/m);
});

test('.rpm packaging rejects an unknown architecture', () => {
  const { root, binDir, capture, out } = setup();
  const bundle = makeBundle(join(root, 'bundle'));
  const result = runScript('build-rpm.sh', [bundle, packageVersion, 'riscv64', out], { binDir, capture });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /unknown arch riscv64/);
});

test('Flatpak bundles use the GNOME 51 runtime and confined permissions', () => {
  const { root, binDir, capture, out } = setup();
  const bundle = makeBundle(join(root, 'bundle'));
  writeStub(binDir, 'flatpak-builder', `
for arg in "$@"; do
  printf '%s\\n' "$arg" >> "$TEST_CAPTURE/flatpak-builder-args"
done
manifest="\${@: -1}"
[ -f "$manifest" ]
[ -f bundle.tar ]
cp "$manifest" "$TEST_CAPTURE/flatpak-manifest.yml"
tar -tf bundle.tar > "$TEST_CAPTURE/flatpak-archive.txt"
mkdir -p repo
`);
  writeStub(binDir, 'flatpak', `
printf '%s\\n' "$@" > "$TEST_CAPTURE/flatpak-args"
args=("$@")
n=\${#args[@]}
out="\${args[$((n-2))]}"
[ "\${args[0]}" = build-bundle ]
[ "\${args[$((n-1))]}" = "${appId}" ]
mkdir -p "$(dirname "$out")"
printf 'fake flatpak' > "$out"
`);

  const x64 = runScript('build-flatpak.sh', [bundle, packageVersion, 'x64', out], { binDir, capture });
  assertOk(x64, 'build-flatpak.sh x64');
  const flatpakPath = join(out, `stutastic-planner-${packageVersion}-linux-x64.flatpak`);
  assert.equal(existsSync(flatpakPath), true);

  const manifest = readFileSync(join(capture, 'flatpak-manifest.yml'), 'utf8');
  assert.match(manifest, /^id: com\.danishstudioproduction\.planner$/m);
  assert.match(manifest, /^runtime: org\.gnome\.Platform$/m);
  assert.match(manifest, /^runtime-version: '51'$/m);
  assert.match(manifest, /^sdk: org\.gnome\.Sdk$/m);
  assert.match(manifest, /^command: stutastic-planner$/m);
  assert.match(manifest, /^finish-args:$/m);
  for (const permission of [
    '--share=network',
    '--socket=wayland',
    '--socket=fallback-x11',
    '--device=dri',
    '--filesystem=home',
    '--talk-name=org.freedesktop.Flatpak',
    '--talk-name=org.freedesktop.secrets',
    '--talk-name=org.freedesktop.Notifications',
    '--talk-name=org.kde.StatusNotifierWatcher',
  ]) {
    assert.match(manifest, new RegExp(`^  - ${permission.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  }
  assert.match(manifest, /^    buildsystem: simple$/m);
  assert.match(manifest, /type: archive/);
  assert.match(manifest, /path: bundle\.tar/);
  assert.match(manifest, /dest: bundle/);
  assert.match(manifest, /strip-components: 0/);
  assert.match(manifest, /type: file/);
  assert.match(manifest, /path: stutastic-planner\.desktop/);
  assert.match(manifest, /cp -R bundle\/\. \/app\/stutastic-planner\//);
  assert.match(manifest, new RegExp(`/app/share/applications/${appId.replaceAll('.', '\\.')}\\.desktop`));
  assert.match(manifest, new RegExp(`/app/share/icons/hicolor/512x512/apps/${appId.replaceAll('.', '\\.')}\\.png`));
  assert.match(manifest, /\/app\/bin\/stutastic-planner/);

  const parsedManifest = spawnSync(
    'ruby',
    ['-e', 'require "yaml"; YAML.load_file(ARGV.fetch(0))', join(capture, 'flatpak-manifest.yml')],
    { encoding: 'utf8' },
  );
  assert.equal(parsedManifest.status, 0, parsedManifest.stderr);

  const archive = readFileSync(join(capture, 'flatpak-archive.txt'), 'utf8');
  assert.match(archive, /^\.\/planner$/m);
  assert.match(archive, /^\.\/lib\/libapp\.so$/m);
  assert.match(archive, /^\.\/data\/app_icon\.png$/m);

  const flatpakArgs = readFileSync(join(capture, 'flatpak-args'), 'utf8').trim().split('\n');
  assert.equal(flatpakArgs[0], 'build-bundle');
  assert.ok(flatpakArgs.includes(`--runtime-repo=${flathubRuntimeRepo}`));
  assert.ok(flatpakArgs.includes('--arch=x86_64'));
  assert.ok(flatpakArgs.includes(appId));
  assert.equal(flatpakArgs.at(-2), flatpakPath);

  const arm64 = runScript('build-flatpak.sh', [bundle, packageVersion, 'arm64', out], { binDir, capture });
  assertOk(arm64, 'build-flatpak.sh arm64');
  const armPath = join(out, `stutastic-planner-${packageVersion}-linux-arm64.flatpak`);
  assert.equal(existsSync(armPath), true);
  const armArgs = readFileSync(join(capture, 'flatpak-args'), 'utf8').trim().split('\n');
  assert.ok(armArgs.includes('--arch=aarch64'));
  assert.equal(armArgs.at(-2), armPath);
});

test('Flatpak packaging rejects an unknown architecture', () => {
  const { root, binDir, capture, out } = setup();
  const bundle = makeBundle(join(root, 'bundle'));
  const result = runScript('build-flatpak.sh', [bundle, packageVersion, 'riscv64', out], { binDir, capture });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /unknown arch riscv64/);
});

test('Snap packages use core24, strict confinement, the GNOME extension and a dump part', () => {
  const { root, binDir, capture, out } = setup();
  const bundle = makeBundle(join(root, 'bundle'));
  writeStub(binDir, 'snapcraft', `
printf '%s\\n' "$@" > "$TEST_CAPTURE/snapcraft-args"
[ -f snap/snapcraft.yaml ]
[ -f bundle/planner ]
[ -f bundle/lib/libapp.so ]
cp snap/snapcraft.yaml "$TEST_CAPTURE/snapcraft.yaml"
cp snap/gui/stutastic-planner.desktop "$TEST_CAPTURE/snap-desktop"
cp snap/gui/stutastic-planner.png "$TEST_CAPTURE/snap-icon"
cp bundle/data/app_icon.png "$TEST_CAPTURE/bundle-icon"
version="$(awk -F"'" '/^version: / { print $2; exit }' snap/snapcraft.yaml)"
arch="$(awk '/^  amd64:$/ { print "amd64"; exit } /^  arm64:$/ { print "arm64"; exit }' snap/snapcraft.yaml)"
[ -n "$version" ] && [ -n "$arch" ]
printf 'fake snap' > "stutastic-planner_\${version}_\${arch}.snap"
`);

  const x64 = runScript('build-snap.sh', [bundle, packageVersion, 'x64', out], { binDir, capture });
  assertOk(x64, 'build-snap.sh x64');
  const snapPath = join(out, `stutastic-planner_${packageVersion}_amd64.snap`);
  assert.equal(existsSync(snapPath), true);

  const args = readFileSync(join(capture, 'snapcraft-args'), 'utf8').trim().split('\n');
  assert.deepEqual(args, ['pack', '--destructive-mode']);

  const yaml = readFileSync(join(capture, 'snapcraft.yaml'), 'utf8');
  assert.match(yaml, /^name: stutastic-planner$/m);
  assert.match(yaml, /^version: '3\.0\.0-10901'$/m);
  assert.match(yaml, /^base: core24$/m);
  assert.match(yaml, /^grade: stable$/m);
  assert.match(yaml, /^confinement: strict$/m);
  assert.match(yaml, /^slots:$/m);
  assert.match(yaml, /^  dbus-stutastic-planner:$/m);
  assert.match(yaml, /^    interface: dbus$/m);
  assert.match(yaml, /^    bus: session$/m);
  assert.match(yaml, /^    name: com\.danishstudioproduction\.planner$/m);
  assert.match(yaml, /^apps:$/m);
  assert.match(yaml, /^  stutastic-planner:$/m);
  assert.match(yaml, /^    command: bin\/stutastic-planner$/m);
  assert.match(yaml, /^    extensions: \[gnome\]$/m);
  assert.match(yaml, /^    refresh-mode: ignore-running$/m);
  assert.match(yaml, /^      - dbus-stutastic-planner$/m);
  assert.match(yaml, /^      - network$/m);
  assert.match(yaml, /^      - network-bind$/m);
  assert.match(yaml, /^      - home$/m);
  assert.match(yaml, /^      - password-manager-service$/m);
  assert.match(yaml, /^      - snapd-control$/m);
  assert.match(yaml, /^    plugin: dump$/m);
  assert.match(yaml, /^    source: bundle$/m);
  assert.match(yaml, /^  amd64:$/m);
  assert.match(yaml, /^    build-on: \[amd64\]$/m);
  assert.match(yaml, /^    build-for: \[amd64\]$/m);
  assert.match(yaml, /opt\/stutastic-planner\/planner/);
  assert.match(yaml, /opt\/stutastic-planner\/lib/);
  assert.match(yaml, /opt\/stutastic-planner\/data/);
  assert.match(yaml, /\$SNAP\/opt\/stutastic-planner\/planner/);

  const parsedYaml = spawnSync(
    'ruby',
    [
      '-e',
      'require "yaml"; print YAML.load_file(ARGV.fetch(0)).fetch("parts").fetch("stutastic-planner").fetch("override-build")',
      join(capture, 'snapcraft.yaml'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(parsedYaml.status, 0, parsedYaml.stderr);
  assert.match(parsedYaml.stdout, /"\$SNAP\/opt\/stutastic-planner\/planner" "\$@"/);
  assert.match(parsedYaml.stdout, /75/);
  const overrideSyntax = spawnSync('bash', ['-n'], {
    input: parsedYaml.stdout,
    encoding: 'utf8',
  });
  assert.equal(overrideSyntax.status, 0, overrideSyntax.stderr);

  const desktop = readFileSync(join(capture, 'snap-desktop'), 'utf8');
  assert.match(desktop, /^Exec=stutastic-planner %U$/m);
  assert.match(desktop, /^Icon=\$\{SNAP\}\/meta\/gui\/stutastic-planner\.png$/m);
  assert.match(desktop, /^StartupWMClass=com\.danishstudioproduction\.planner$/m);
  assert.match(desktop, /^MimeType=x-scheme-handler\/stutastic-planner;$/m);
  assert.equal(readFileSync(join(capture, 'snap-icon'), 'utf8'), 'PNG');
  assert.equal(readFileSync(join(capture, 'bundle-icon'), 'utf8'), 'PNG');

  const arm64 = runScript('build-snap.sh', [bundle, packageVersion, 'arm64', out], { binDir, capture });
  assertOk(arm64, 'build-snap.sh arm64');
  assert.equal(existsSync(join(out, `stutastic-planner_${packageVersion}_arm64.snap`)), true);
  assert.match(readFileSync(join(capture, 'snapcraft.yaml'), 'utf8'), /^  arm64:$/m);
});

test('the Snap launcher re-execs the new revision after exit 75 and rebases paths', () => {
  const wrapper = snapWrapperFromBuild();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'snap-wrapper-')));
  const snapRoot = join(root, 'stutastic-planner');
  const capture = join(root, 'capture');
  mkdirSync(capture, { recursive: true });
  const oldDir = join(snapRoot, '1');
  const newDir = join(snapRoot, '2');
  const oldHome = join(root, 'home', 'snap', 'stutastic-planner', '1');
  const newHome = join(root, 'home', 'snap', 'stutastic-planner', '2');
  const oldData = join(root, 'var', 'snap', 'stutastic-planner', '1');
  const newData = join(root, 'var', 'snap', 'stutastic-planner', '2');
  makeSnapRevision(snapRoot, '1', wrapper, 'printf old > "$TEST_CAPTURE/old-ran"\nexit 75');
  makeSnapRevision(
    snapRoot,
    '2',
    wrapper,
    `printf '%s\\n' "SNAP=$SNAP" "SNAP_REVISION=$SNAP_REVISION" "SNAP_DATA=$SNAP_DATA" "SNAP_USER_DATA=$SNAP_USER_DATA" "HOME=$HOME" "XDG_DATA_HOME=$XDG_DATA_HOME" "XDG_CONFIG_HOME=$XDG_CONFIG_HOME" "XDG_CACHE_HOME=$XDG_CACHE_HOME" "XDG_STATE_HOME=$XDG_STATE_HOME" > "$TEST_CAPTURE/env"\nexit 0`,
  );
  symlinkSync('2', join(snapRoot, 'current'));

  const result = spawnSync(join(oldDir, 'bin', 'stutastic-planner'), [], {
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...process.env,
      SNAP: oldDir,
      SNAP_REVISION: '1',
      SNAP_DATA: oldData,
      SNAP_USER_DATA: oldHome,
      HOME: oldHome,
      XDG_DATA_HOME: join(oldHome, '.local', 'share'),
      XDG_CONFIG_HOME: join(oldHome, '.config'),
      XDG_CACHE_HOME: join(oldHome, '.cache'),
      XDG_STATE_HOME: join(oldHome, '.local', 'state'),
      TEST_CAPTURE: capture,
    },
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(existsSync(join(capture, 'old-ran')), true);
  const env = Object.fromEntries(
    readFileSync(join(capture, 'env'), 'utf8').trim().split('\n').map((line) => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)];
    }),
  );
  assert.equal(env.SNAP, newDir);
  assert.equal(env.SNAP_REVISION, '2');
  assert.equal(env.SNAP_DATA, newData);
  assert.equal(env.SNAP_USER_DATA, newHome);
  assert.equal(env.HOME, newHome);
  assert.equal(env.XDG_DATA_HOME, join(newHome, '.local', 'share'));
  assert.equal(env.XDG_CONFIG_HOME, join(newHome, '.config'));
  assert.equal(env.XDG_CACHE_HOME, join(newHome, '.cache'));
  assert.equal(env.XDG_STATE_HOME, join(newHome, '.local', 'state'));
});

test('the Snap launcher propagates other exits and never loops on an unchanged revision', () => {
  const wrapper = snapWrapperFromBuild();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'snap-wrapper-')));
  const snapRoot = join(root, 'stutastic-planner');
  makeSnapRevision(snapRoot, '1', wrapper, 'exit 42');
  const normal = spawnSync(join(snapRoot, '1', 'bin', 'stutastic-planner'), [], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, SNAP: join(snapRoot, '1'), SNAP_REVISION: '1', HOME: root },
  });
  assert.equal(normal.status, 42, `${normal.stdout}\n${normal.stderr}`);

  const restartedRoot = join(root, 'restarted');
  makeSnapRevision(restartedRoot, '1', wrapper, 'exit 75');
  symlinkSync('1', join(restartedRoot, 'current'));
  const unchanged = spawnSync(join(restartedRoot, '1', 'bin', 'stutastic-planner'), [], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, SNAP: join(restartedRoot, '1'), SNAP_REVISION: '1', HOME: root },
  });
  assert.equal(unchanged.status, 75, `${unchanged.stdout}\n${unchanged.stderr}`);
});

test('Snap packaging rejects an unknown architecture', () => {
  const { root, binDir, capture, out } = setup();
  const bundle = makeBundle(join(root, 'bundle'));
  const result = runScript('build-snap.sh', [bundle, packageVersion, 'riscv64', out], { binDir, capture });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /unknown arch riscv64/);
});

test('the desktop workflow installs the packaging tools and builds all Linux formats', () => {
  const workflow = readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /rpm rpm2cpio cpio flatpak flatpak-builder/);
  assert.match(workflow, /sudo snap install snapcraft --classic/);
  assert.match(workflow, /flatpak remote-add --if-not-exists --user flathub/);
  assert.match(workflow, /flatpak install -y --user --arch="\$flatpak_arch" flathub/);
  assert.ok(workflow.includes('org.gnome.Platform//51 org.gnome.Sdk//51'));
  for (const script of [
    'build-appimage.sh', 'build-deb.sh', 'build-rpm.sh', 'build-flatpak.sh', 'build-snap.sh',
  ]) {
    assert.ok(
      workflow.includes(`scripts/desktop/${script}`),
      `workflow does not run ${script}`,
    );
  }
  assert.match(workflow, /sudo env "PATH=\$PATH:\/snap\/bin" bash scripts\/desktop\/build-snap\.sh/);
});

test('the desktop workflow checks and publishes every Linux package asset', () => {
  const workflow = readFileSync(workflowPath, 'utf8');
  for (const expected of [
    'stutastic-planner-$PACKAGE_VERSION-windows-x64-setup.exe',
    'stutastic-planner-$PACKAGE_VERSION-linux-x64.AppImage',
    'stutastic-planner-$PACKAGE_VERSION-linux-arm64.AppImage',
    'stutastic-planner_${PACKAGE_VERSION}_amd64.deb',
    'stutastic-planner_${PACKAGE_VERSION}_arm64.deb',
    'stutastic-planner-$PACKAGE_VERSION.x86_64.rpm',
    'stutastic-planner-$PACKAGE_VERSION.aarch64.rpm',
    'stutastic-planner-$PACKAGE_VERSION-linux-x64.flatpak',
    'stutastic-planner-$PACKAGE_VERSION-linux-arm64.flatpak',
    'stutastic-planner_${PACKAGE_VERSION}_amd64.snap',
    'stutastic-planner_${PACKAGE_VERSION}_arm64.snap',
  ]) {
    assert.ok(workflow.includes(expected), `workflow is missing ${expected}`);
  }
  for (const key of [
    'linux-x64-rpm', 'linux-arm64-rpm', 'linux-x64-flatpak', 'linux-arm64-flatpak',
    'linux-x64-snap', 'linux-arm64-snap',
  ]) {
    assert.match(workflow, new RegExp(`asset ${key} `), `manifest is missing ${key}`);
  }
  assert.match(workflow, /rpm -qp --queryformat/);
  assert.match(workflow, /rpm2cpio/);
  assert.match(workflow, /flatpak info --user --show-metadata/);
  assert.match(workflow, /org\.freedesktop\.Flatpak=talk/);
  assert.match(workflow, /unsquashfs -cat/);
  assert.match(workflow, /snapd-control/);
  assert.match(workflow, /refresh-mode: ignore-running/);
  assert.match(workflow, /SNAP_REVISION/);
  assert.match(workflow, /package-format/);
  assert.ok(workflow.includes('--latest=false'));
  assert.match(workflow, /assert-latest-unchanged\.sh/);

  const publish = workflow.slice(
    workflow.indexOf('- name: Publish desktop-v<version>-<build>'),
    workflow.indexOf('- name: Sign and publish the update manifest'),
  );
  assert.match(publish, /missing release asset/);
  assert.ok(
    publish.indexOf('missing release asset') < publish.indexOf('gh release create'),
    'the workflow must check the complete asset set before creating the release',
  );
});

test('the desktop workflow is valid YAML', () => {
  const parsed = spawnSync(
    'ruby',
    ['-e', 'require "yaml"; YAML.load_file(ARGV.fetch(0))', workflowPath],
    { encoding: 'utf8' },
  );
  assert.equal(parsed.status, 0, parsed.stderr);
});
