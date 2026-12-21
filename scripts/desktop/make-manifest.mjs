// Writes desktop.json and its signatures for the Windows and Linux apps'
// update check (planner desktop design, 2026-11-22).
//
// The app downloads desktop.json and desktop.json.sig from the
// `desktop-channel` release, verifies the signature with the public key built
// into it, and refuses any download whose SHA-256 differs from the one listed
// here. The private key never leaves the DESKTOP_UPDATE_SIGNING_KEY secret.
//
// Post-quantum readiness (planner plan 2026-12-08): the same bytes are also
// signed with ML-DSA-65 into desktop.json.mldsa65.sig, from the
// DESKTOP_UPDATE_MLDSA_KEY secret. desktop.json.sig is unchanged, so
// installed apps keep updating; apps from then on require both. Both
// signatures are checked here before anything is written.
//
// Each build carries the same build number as the Apple builds of that
// dispatch, 3.0.0 (4601), so a rebuild of one version is still an update; a
// manifest that isn't newer than the channel's current one is refused, as
// installed copies would never take it (desktop build numbers, 2026-11-23).
//
//   node scripts/desktop/make-manifest.mjs --version 3.0.0 --build 4601 \
//     --notes-file notes.txt --asset windows-x64=<url>=<sha256> [--asset ...] \
//     [--previous current-desktop.json] \
//     --key-env DESKTOP_UPDATE_SIGNING_KEY \
//     --mldsa-key-env DESKTOP_UPDATE_MLDSA_KEY --out dist
import { createPrivateKey, createPublicKey, sign as edSign, verify } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The downloads the app knows how to install, by its own key. */
export const PLATFORM_KEYS = [
    'windows-x64', 'linux-x64-appimage', 'linux-arm64-appimage', 'linux-x64-deb', 'linux-arm64-deb',
    'linux-x64-rpm', 'linux-arm64-rpm', 'linux-x64-flatpak', 'linux-arm64-flatpak',
    'linux-x64-snap', 'linux-arm64-snap',
];

function buildNumber(build) {
    if (!/^[1-9]\d*$/.test(String(build)) || !Number.isSafeInteger(Number(build))) {
        throw new Error(`bad build number: ${build}`);
    }
    return Number(build);
}

/** [version, build] for comparing; a manifest from before build numbers is build 0. */
function rank({ version, build }) {
    const parts = String(version).split('.').map(Number);
    return [...parts, Number.isSafeInteger(build) ? build : 0];
}

/** Throws unless [next] is a later release than [previous] (null or {}: none yet). */
export function assertNewer(previous, next) {
    if (!previous?.version) return;
    const a = rank(next);
    const b = rank(previous);
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            if (a[i] > b[i]) return;
            break;
        }
    }
    const label = (m) => `${m.version} (${m.build ?? 0})`;
    throw new Error(`${label(next)} is not newer than the channel's ${label(previous)}`);
}

/** The manifest object; throws on anything the app would refuse. */
export function buildManifest({ version, build, notes, assets, now = new Date() }) {
    if (!/^\d+\.\d+\.\d+$/.test(String(version))) throw new Error(`bad version: ${version}`);
    const number = buildNumber(build);
    const checked = {};
    for (const [key, value] of Object.entries(assets)) {
        if (!PLATFORM_KEYS.includes(key)) throw new Error(`unknown platform key: ${key}`);
        if (typeof value?.url !== 'string' || !value.url) throw new Error(`missing url for ${key}`);
        if (!/^[0-9a-f]{64}$/.test(String(value.sha256))) throw new Error(`bad sha256 for ${key}`);
        checked[key] = { url: value.url, sha256: value.sha256 };
    }
    return {
        version: String(version),
        build: number,
        notes: String(notes ?? ''),
        publishedAt: now.toISOString(),
        assets: checked,
    };
}

function privateKey(keyBase64) {
    return createPrivateKey(Buffer.from(keyBase64, 'base64').toString('utf8'));
}

/** Base64 Ed25519 signature of [bytes] with the PKCS8 PEM in [keyBase64]. */
export function sign(bytes, keyBase64) {
    return edSign(null, bytes, privateKey(keyBase64)).toString('base64');
}

/** The raw 32-byte public key, base64, as the app embeds it. */
export function rawPublicKey(keyBase64) {
    const der = createPublicKey(privateKey(keyBase64)).export({ type: 'spki', format: 'der' });
    return der.subarray(der.length - 32).toString('base64');
}

/** Base64 ML-DSA-65 signature (pure, empty context) of [bytes]. */
export function signMlDsa(bytes, keyBase64) {
    const key = privateKey(keyBase64);
    if (key.asymmetricKeyType !== 'ml-dsa-65') {
        throw new Error(`the ML-DSA signing key is ${key.asymmetricKeyType}, not ml-dsa-65`);
    }
    return edSign(null, bytes, key).toString('base64');
}

/** The raw 1952-byte ML-DSA-65 public key, base64, as the app pins it. */
export function rawMlDsaPublicKey(keyBase64) {
    const jwk = createPublicKey(privateKey(keyBase64)).export({ format: 'jwk' });
    return Buffer.from(jwk.pub, 'base64url').toString('base64');
}

function edPublicKey(rawBase64) {
    return createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(rawBase64, 'base64').toString('base64url') },
        format: 'jwk',
    });
}

function mlPublicKey(rawBase64) {
    return createPublicKey({
        key: { kty: 'AKP', alg: 'ML-DSA-65', pub: Buffer.from(rawBase64, 'base64').toString('base64url') },
        format: 'jwk',
    });
}

/** True only when both signatures verify over [bytes], as new apps require. */
export function verifyBoth(bytes, edSigBase64, edPubBase64, mlSigBase64, mlPubBase64) {
    try {
        const edSig = Buffer.from(String(edSigBase64).trim(), 'base64');
        const mlSig = Buffer.from(String(mlSigBase64).trim(), 'base64');
        if (edSig.length === 0 || mlSig.length === 0) return false;
        return verify(null, bytes, edPublicKey(edPubBase64), edSig)
            && verify(null, bytes, mlPublicKey(mlPubBase64), mlSig);
    } catch {
        return false;
    }
}

export function writeManifest({
    version, build, notes, assets, keyBase64, mlDsaKeyBase64, out, now, previous = null,
}) {
    if (!mlDsaKeyBase64) throw new Error('the ML-DSA signing key is not set');
    const manifest = buildManifest({ version, build, notes, assets, now });
    assertNewer(previous, manifest);
    const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    const edSig = sign(bytes, keyBase64);
    const mlSig = signMlDsa(bytes, mlDsaKeyBase64);
    // A channel the apps can't verify would stop every update: check both
    // signatures against the keys' own public halves before writing.
    if (!verifyBoth(bytes, edSig, rawPublicKey(keyBase64), mlSig, rawMlDsaPublicKey(mlDsaKeyBase64))) {
        throw new Error('the new signatures did not verify; nothing was written');
    }
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'desktop.json'), bytes);
    writeFileSync(join(out, 'desktop.json.sig'), `${edSig}\n`);
    writeFileSync(join(out, 'desktop.json.mldsa65.sig'), `${mlSig}\n`);
}

function cli(argv) {
    const args = { assets: {} };
    for (let i = 0; i < argv.length; i += 2) {
        const [flag, value] = [argv[i], argv[i + 1]];
        if (flag === '--asset') {
            const [key, url, sha256] = value.split('=');
            args.assets[key] = { url, sha256 };
        } else if (flag === '--version') args.version = value;
        else if (flag === '--build') args.build = value;
        else if (flag === '--previous') args.previous = JSON.parse(readFileSync(value, 'utf8'));
        else if (flag === '--notes-file') args.notes = readFileSync(value, 'utf8').trim();
        else if (flag === '--key-env') args.keyBase64 = process.env[value];
        else if (flag === '--mldsa-key-env') args.mlDsaKeyBase64 = process.env[value];
        else if (flag === '--out') args.out = value;
        else throw new Error(`unknown flag: ${flag}`);
    }
    if (!args.keyBase64) throw new Error('the signing key is not set');
    writeManifest(args);
}

// Real paths: a /tmp link (macOS) made a plain URL comparison skip the CLI.
function startedDirectly() {
    try {
        return realpathSync(process.argv[1] || '') === fileURLToPath(import.meta.url);
    } catch {
        return false;
    }
}

if (startedDirectly()) {
    try {
        cli(process.argv.slice(2));
    } catch (err) {
        console.error(`::error::${err.message}`);
        process.exit(1);
    }
}
