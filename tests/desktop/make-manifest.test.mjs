import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertNewer, buildManifest, PLATFORM_KEYS, rawMlDsaPublicKey, rawPublicKey, sign, signMlDsa,
  verifyBoth, writeManifest,
} from '../../scripts/desktop/make-manifest.mjs';

// The Windows and Linux apps check desktop.json for updates and refuse any
// file whose signature or checksum doesn't match (planner desktop design,
// 2026-11-22).
const SHA = 'a'.repeat(64);
const asset = (url) => ({ url, sha256: SHA });

// Post-quantum readiness (planner plan 2026-12-08): desktop.json is also
// signed with ML-DSA-65, and new apps require both signatures.
function mlKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ml-dsa-65');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { mlBase64: Buffer.from(pem).toString('base64'), mlPublicKey: publicKey };
}

const ML = mlKeys();

function keys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { pemBase64: Buffer.from(pem).toString('base64'), publicKey };
}

test('signature verifies over the exact file bytes', () => {
  const { pemBase64, publicKey } = keys();
  const out = mkdtempSync(join(tmpdir(), 'manifest-'));
  writeManifest({
    version: '2.0.0',
    build: 4601,
    notes: 'First desktop release',
    assets: { 'windows-x64': asset('https://example/x.exe') },
    keyBase64: pemBase64,
    mlDsaKeyBase64: ML.mlBase64,
    out,
    now: new Date('2026-11-22T10:00:00Z'),
  });
  const bytes = readFileSync(join(out, 'desktop.json'));
  const signature = Buffer.from(readFileSync(join(out, 'desktop.json.sig'), 'utf8'), 'base64');
  assert.equal(verify(null, bytes, publicKey, signature), true);
  assert.deepEqual(JSON.parse(bytes), {
    version: '2.0.0',
    build: 4601,
    notes: 'First desktop release',
    publishedAt: '2026-11-22T10:00:00.000Z',
    assets: { 'windows-x64': asset('https://example/x.exe') },
  });
  // A changed byte no longer verifies.
  const changed = Buffer.from(bytes);
  changed[10] ^= 1;
  assert.equal(verify(null, changed, publicKey, signature), false);
});

test('refuses an unknown platform key', () => {
  assert.throws(
    () => buildManifest({ version: '2.0.0', build: 1, notes: '', assets: { 'mac-arm64': asset('u') } }),
    /unknown platform key: mac-arm64/,
  );
});

test('refuses a sha256 that is not 64 hex characters', () => {
  assert.throws(
    () => buildManifest({ version: '2.0.0', build: 1, notes: '', assets: { 'windows-x64': { url: 'u', sha256: 'abc' } } }),
    /sha256/,
  );
});

test('refuses a version that is not x.y.z', () => {
  assert.throws(() => buildManifest({ version: 'v2', build: 1, notes: '', assets: {} }), /version/);
});

test('the platform keys are the eleven the app looks for', () => {
  assert.deepEqual(PLATFORM_KEYS, [
    'windows-x64', 'linux-x64-appimage', 'linux-arm64-appimage', 'linux-x64-deb', 'linux-arm64-deb',
    'linux-x64-rpm', 'linux-arm64-rpm', 'linux-x64-flatpak', 'linux-arm64-flatpak',
    'linux-x64-snap', 'linux-arm64-snap',
  ]);
});

test('rawPublicKey gives the 32 bytes the app embeds', () => {
  const { pemBase64, publicKey } = keys();
  const raw = Buffer.from(rawPublicKey(pemBase64), 'base64');
  assert.equal(raw.length, 32);
  const der = publicKey.export({ type: 'spki', format: 'der' });
  assert.deepEqual(raw, der.subarray(der.length - 32));
  assert.equal(typeof sign(Buffer.from('x'), pemBase64), 'string');
});

// Desktop builds carry Apple's build number, 3.0.0 (4601), so a rebuild of
// the same version is still an update (desktop build numbers, 2026-11-23).
test('refuses a build number that is not a positive whole number', () => {
  for (const build of [undefined, 0, -1, 1.5, '12a']) {
    assert.throws(() => buildManifest({ version: '3.0.0', build, notes: '', assets: {} }), /build/);
  }
  assert.equal(buildManifest({ version: '3.0.0', build: '4601', notes: '', assets: {} }).build, 4601);
});

test('a new manifest must be newer than the one on the channel', () => {
  const next = { version: '3.0.0', build: 4601 };
  assertNewer(null, next);
  // No channel yet.
  assertNewer({}, next);
  // The first desktop release had no build number.
  assertNewer({ version: '3.0.0' }, next);
  assertNewer({ version: '3.0.0', build: 4501 }, next);
  assertNewer({ version: '2.9.9', build: 9999 }, next);
  assert.throws(() => assertNewer({ version: '3.0.0', build: 4601 }, next), /not newer/);
  assert.throws(() => assertNewer({ version: '3.0.0', build: 4701 }, next), /not newer/);
  assert.throws(() => assertNewer({ version: '3.0.1', build: 1 }, next), /not newer/);
});

const script = fileURLToPath(new URL('../../scripts/desktop/make-manifest.mjs', import.meta.url));
const manifestArgs = {
  version: '3.0.0',
  build: 10401,
  notes: 'Post-quantum',
  assets: { 'linux-x64-deb': asset('https://example/x.deb') },
  now: new Date('2026-12-08T10:00:00Z'),
};

test('signs desktop.json with ML-DSA-65 alongside Ed25519', () => {
  const { pemBase64, publicKey } = keys();
  const out = mkdtempSync(join(tmpdir(), 'manifest-'));
  writeManifest({ ...manifestArgs, keyBase64: pemBase64, mlDsaKeyBase64: ML.mlBase64, out });
  const bytes = readFileSync(join(out, 'desktop.json'));
  const edSig = readFileSync(join(out, 'desktop.json.sig'), 'utf8');
  const mlSig = readFileSync(join(out, 'desktop.json.mldsa65.sig'), 'utf8');
  assert.match(mlSig, /^[A-Za-z0-9+/]+=*\n$/);
  assert.equal(Buffer.from(mlSig.trim(), 'base64').length, 3309);
  assert.equal(verify(null, bytes, ML.mlPublicKey, Buffer.from(mlSig.trim(), 'base64')), true);
  assert.equal(verify(null, bytes, publicKey, Buffer.from(edSig.trim(), 'base64')), true);
  assert.equal(
    verifyBoth(bytes, edSig, rawPublicKey(pemBase64), mlSig, rawMlDsaPublicKey(ML.mlBase64)),
    true,
  );
});

test('the Ed25519 signature is unchanged, so installed apps keep updating', () => {
  const { pemBase64 } = keys();
  const out = mkdtempSync(join(tmpdir(), 'manifest-'));
  writeManifest({ ...manifestArgs, keyBase64: pemBase64, mlDsaKeyBase64: ML.mlBase64, out });
  const bytes = readFileSync(join(out, 'desktop.json'));
  // Ed25519 is deterministic: the file is exactly what the old code wrote.
  assert.equal(readFileSync(join(out, 'desktop.json.sig'), 'utf8'), `${sign(bytes, pemBase64)}\n`);
});

test('refuses to publish without the ML-DSA key, writing nothing', () => {
  const { pemBase64 } = keys();
  const out = join(mkdtempSync(join(tmpdir(), 'manifest-')), 'channel');
  assert.throws(
    () => writeManifest({ ...manifestArgs, keyBase64: pemBase64, out }),
    /ML-DSA signing key is not set/,
  );
  assert.equal(existsSync(join(out, 'desktop.json')), false);
});

test('verifyBoth refuses a manifest only one key vouches for', () => {
  const { pemBase64 } = keys();
  const edPub = rawPublicKey(pemBase64);
  const mlPub = rawMlDsaPublicKey(ML.mlBase64);
  const bytes = Buffer.from('{"version":"3.0.0"}\n');
  const other = Buffer.from('{"version":"9.9.9"}\n');
  const edSig = sign(bytes, pemBase64);
  const mlSig = signMlDsa(bytes, ML.mlBase64);
  assert.equal(verifyBoth(bytes, edSig, edPub, mlSig, mlPub), true);
  assert.equal(verifyBoth(other, sign(other, pemBase64), edPub, mlSig, mlPub), false);
  assert.equal(verifyBoth(other, edSig, edPub, signMlDsa(other, ML.mlBase64), mlPub), false);
  assert.equal(verifyBoth(bytes, edSig, edPub, '', mlPub), false);
  assert.equal(verifyBoth(bytes, edSig, edPub, 'not base64!', mlPub), false);
});

test('rawMlDsaPublicKey gives the 1952 bytes the app pins', () => {
  const raw = Buffer.from(rawMlDsaPublicKey(ML.mlBase64), 'base64');
  assert.equal(raw.length, 1952);
  const fromJwk = createPublicKey({
    key: { kty: 'AKP', alg: 'ML-DSA-65', pub: raw.toString('base64url') },
    format: 'jwk',
  });
  assert.equal(fromJwk.asymmetricKeyType, 'ml-dsa-65');
});

function cliEnv() {
  const { pemBase64 } = keys();
  return { ...process.env, ED_KEY: pemBase64, ML_KEY: ML.mlBase64 };
}

const cliArgs = (out) => [
  '--version', '3.0.0', '--build', '10401',
  '--asset', `linux-x64-deb=https://example/x.deb=${SHA}`,
  '--key-env', 'ED_KEY', '--mldsa-key-env', 'ML_KEY', '--out', out,
];

test('the command line writes all three files with --mldsa-key-env', () => {
  const out = mkdtempSync(join(tmpdir(), 'manifest-'));
  execFileSync(process.execPath, [script, ...cliArgs(out)], { env: cliEnv() });
  for (const file of ['desktop.json', 'desktop.json.sig', 'desktop.json.mldsa65.sig']) {
    assert.equal(existsSync(join(out, file)), true, file);
  }
});

test('the command line fails when the ML-DSA secret is empty', () => {
  const out = mkdtempSync(join(tmpdir(), 'manifest-'));
  const result = spawnSync(process.execPath, [script, ...cliArgs(out)], {
    env: { ...cliEnv(), ML_KEY: '' },
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ML-DSA signing key is not set/);
});

test('the command line runs when started through a symlinked path', () => {
  const link = join(mkdtempSync(join(tmpdir(), 'manifest-link-')), 'scripts');
  symlinkSync(join(script, '..'), link);
  const out = mkdtempSync(join(tmpdir(), 'manifest-'));
  execFileSync(process.execPath, [join(link, 'make-manifest.mjs'), ...cliArgs(out)], { env: cliEnv() });
  assert.equal(existsSync(join(out, 'desktop.json.mldsa65.sig')), true);
});
