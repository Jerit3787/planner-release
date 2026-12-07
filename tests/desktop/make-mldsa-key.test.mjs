import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Post-quantum readiness, Task 4 (planner plan 2026-12-08): the owner makes
// the ML-DSA-65 key that co-signs desktop.json. The private half goes into
// the DESKTOP_UPDATE_MLDSA_KEY secret; only the public half is printed.
const script = fileURLToPath(new URL('../../scripts/desktop/make-mldsa-key.mjs', import.meta.url));

function run(out) {
  return execFileSync(process.execPath, [script, '--out', out], { encoding: 'utf8' });
}

test('prints only the raw ML-DSA-65 public key, in base64', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'mldsa-')), 'keys');
  const stdout = run(out);
  assert.match(stdout, /^[A-Za-z0-9+/]+=*\n$/);
  assert.equal(Buffer.from(stdout.trim(), 'base64').length, 1952);
});

test('writes the private key as base64 PKCS8 PEM, readable only by the owner', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'mldsa-')), 'keys');
  run(out);
  const file = join(out, 'mldsa65.key.b64');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(out).mode & 0o777, 0o700);
  const pem = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64').toString('utf8');
  assert.match(pem, /^-----BEGIN PRIVATE KEY-----/);
  assert.equal(createPrivateKey(pem).asymmetricKeyType, 'ml-dsa-65');
});

test('the printed public key verifies what the private key signs', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'mldsa-')), 'keys');
  const raw = run(out).trim();
  const pem = Buffer.from(readFileSync(join(out, 'mldsa65.key.b64'), 'utf8').trim(), 'base64');
  const message = Buffer.from('{"version":"3.0.0"}\n');
  const signature = sign(null, message, createPrivateKey(pem));
  const publicKey = createPublicKey({
    key: { kty: 'AKP', alg: 'ML-DSA-65', pub: Buffer.from(raw, 'base64').toString('base64url') },
    format: 'jwk',
  });
  assert.equal(verify(null, message, publicKey, signature), true);
});

test('never overwrites an existing key', () => {
  const out = mkdtempSync(join(tmpdir(), 'mldsa-'));
  writeFileSync(join(out, 'mldsa65.key.b64'), 'keep me');
  const result = spawnSync(process.execPath, [script, '--out', out], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /already exists/);
  assert.equal(readFileSync(join(out, 'mldsa65.key.b64'), 'utf8'), 'keep me');
});

test('needs --out', () => {
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--out/);
});

test('runs when started through a symlinked path, as /tmp is on macOS', () => {
  // The owner ran it from /tmp/planner-release (a link to /private/tmp) and
  // it exited silently without making a key.
  const link = join(mkdtempSync(join(tmpdir(), 'mldsa-link-')), 'scripts');
  symlinkSync(join(script, '..'), link);
  const out = join(mkdtempSync(join(tmpdir(), 'mldsa-')), 'keys');
  const stdout = execFileSync(process.execPath, [join(link, 'make-mldsa-key.mjs'), '--out', out], { encoding: 'utf8' });
  assert.equal(Buffer.from(stdout.trim(), 'base64').length, 1952);
  assert.equal(statSync(join(out, 'mldsa65.key.b64')).isFile(), true);
});
