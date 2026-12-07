// Makes the ML-DSA-65 key that co-signs desktop.json alongside the Ed25519
// key (planner post-quantum readiness plan, 2026-12-08). The owner runs this
// once, on their own machine:
//
//   node scripts/desktop/make-mldsa-key.mjs --out <private folder>
//
// It writes <folder>/mldsa65.key.b64 (the PKCS8 PEM in base64, the same
// encoding as DESKTOP_UPDATE_SIGNING_KEY; mode 0600, folder 0700) and prints
// ONLY the raw 1952-byte public key in base64, which the app pins. Store the
// private file as the secret, back it up offline, then delete the copy:
//
//   gh secret set DESKTOP_UPDATE_MLDSA_KEY -R Jerit3787/planner-release \
//     < <folder>/mldsa65.key.b64
//
// It never overwrites an existing key: replacing a pinned key strands every
// installed app that trusts it.
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KEY_FILE = 'mldsa65.key.b64';

function cli(argv) {
    let out;
    for (let i = 0; i < argv.length; i += 2) {
        if (argv[i] === '--out' && argv[i + 1]) out = argv[i + 1];
        else throw new Error(`unknown flag: ${argv[i]}`);
    }
    if (!out) throw new Error('usage: make-mldsa-key.mjs --out <private folder>');

    const file = join(out, KEY_FILE);
    if (existsSync(file)) throw new Error(`${file} already exists; refusing to replace a key`);

    let pair;
    try {
        pair = generateKeyPairSync('ml-dsa-65');
    } catch {
        throw new Error(`Node ${process.version} has no ML-DSA-65; use Node 24.7 or newer`);
    }
    const { privateKey, publicKey } = pair;

    // Check the pair before anything is written: a key that can't sign and
    // verify must never become the secret.
    const probe = Buffer.from('planner desktop.json key check');
    if (!verify(null, probe, publicKey, sign(null, probe, privateKey))) {
        throw new Error('the new key pair failed its own sign/verify check');
    }
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).pub, 'base64url');
    if (raw.length !== 1952) throw new Error(`unexpected public key length ${raw.length}`);

    mkdirSync(out, { recursive: true, mode: 0o700 });
    chmodSync(out, 0o700);
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeFileSync(file, `${Buffer.from(pem).toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(file, 0o600);

    process.stdout.write(`${raw.toString('base64')}\n`);
    process.stderr.write(
        `Private key written to ${file}.\n` +
        'Set it as DESKTOP_UPDATE_MLDSA_KEY, back it up offline, then delete this copy.\n' +
        'The line on stdout is the public key for the app.\n',
    );
}

// Compare real paths: started as /tmp/... on macOS, argv[1] keeps the /tmp
// link while import.meta.url resolves to /private/tmp/..., and a plain URL
// comparison made the script exit silently without making a key.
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
