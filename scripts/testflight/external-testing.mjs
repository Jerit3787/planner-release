// Sends an uploaded TestFlight build to external testers through the App
// Store Connect API: waits for Apple to finish processing it, sets What to
// Test from the app's changelog, adds it to the named external beta groups
// and submits it for beta app review.
//
// This repository and its logs are public, so failures name only the request,
// its status and Apple's error code: never response details, group names or
// tester data.
//
//   ASC_KEY_ID, ASC_PRIVATE_KEY                  App Store Connect API key
//   ASC_ISSUER_ID                                team keys only; empty for an individual key
//   TESTFLIGHT_EXTERNAL_GROUPS                   comma-separated group names
//   BUNDLE_ID, PLATFORM (ios|macos), BUILD_NUMBER, CHANGELOG (changelog.json)
//
//   node scripts/testflight/external-testing.mjs
//
// Without the key or any group it warns and exits 0, so uploads still pass.
import { createSign } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { playReleaseNotes } from '../play/release-notes.mjs';

const API = 'https://api.appstoreconnect.apple.com';
export const WHAT_TO_TEST_LIMIT = 4000;
const PLATFORMS = { ios: 'IOS', macos: 'MAC_OS' };

/**
 * An App Store Connect API token (ES256 JWT), valid for 20 minutes. A team
 * key signs for its issuer; an individual key (no issuer id) for the user.
 */
export function ascToken({ keyId, issuerId, privateKey, now = Math.floor(Date.now() / 1000) }) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = part({ alg: 'ES256', kid: keyId, typ: 'JWT' });
  const who = issuerId ? { iss: issuerId } : { sub: 'user' };
  const body = part({ ...who, iat: now, exp: now + 1200, aud: 'appstoreconnect-v1' });
  const signature = createSign('sha256')
    .update(`${head}.${body}`)
    .sign({ key: privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  return `${head}.${body}.${signature}`;
}

/** What to Test for [build]: the same highlights as About → What's new. */
export function whatToTest(changelog, build) {
  return playReleaseNotes(changelog, build, WHAT_TO_TEST_LIMIT);
}

export function parseGroups(value) {
  return String(value ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

export async function distribute({
  fetch = globalThis.fetch,
  token,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  bundleId,
  platform,
  buildNumber,
  groups,
  notes,
  pollSeconds = 30,
  timeoutMinutes = 60,
}) {
  async function call(method, path, { query, body, allow = [] } = {}) {
    const url = new URL(path, API);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    const response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = response.status === 204 ? {} : await response.json().catch(() => ({}));
    if (!response.ok && !allow.includes(response.status)) {
      const codes = (json.errors ?? []).map((error) => error.code).filter(Boolean).join(', ');
      throw new Error(`${method} ${path} → ${response.status}${codes ? ` ${codes}` : ''}`);
    }
    return { status: response.status, json };
  }

  const ascPlatform = PLATFORMS[platform];
  if (!ascPlatform) throw new Error(`unknown platform ${platform}`);

  const apps = await call('GET', '/v1/apps', { query: { 'filter[bundleId]': bundleId, limit: '1' } });
  const appId = apps.json.data?.[0]?.id;
  if (!appId) throw new Error('no App Store Connect app has this bundle id');

  // Check the groups before waiting on Apple, so a typo fails in seconds.
  const listed = await call('GET', '/v1/betaGroups', { query: { 'filter[app]': appId, limit: '200' } });
  const external = (listed.json.data ?? []).filter((group) => group.attributes?.isInternalGroup === false);
  const chosen = groups.map((name) => external.find((group) => group.attributes.name === name));
  const missing = chosen.filter((group) => !group).length;
  if (missing > 0) {
    throw new Error(`${missing} external group(s) not found; the app has ${external.length} external group(s)`);
  }

  const deadline = now() + timeoutMinutes * 60_000;
  let build;
  for (;;) {
    const found = await call('GET', '/v1/builds', {
      query: {
        'filter[app]': appId,
        'filter[version]': String(buildNumber),
        'filter[preReleaseVersion.platform]': ascPlatform,
        'fields[builds]': 'processingState,version',
        limit: '1',
      },
    });
    build = found.json.data?.[0];
    const state = build?.attributes?.processingState;
    if (state === 'VALID') break;
    if (state === 'FAILED' || state === 'INVALID') throw new Error(`processing ended ${state}`);
    if (now() >= deadline) {
      throw new Error(`build ${buildNumber} still processing after ${timeoutMinutes} minute${timeoutMinutes === 1 ? '' : 's'}`);
    }
    await sleep(pollSeconds * 1000);
  }
  const buildId = build.id;

  const localizations = await call('GET', `/v1/builds/${buildId}/betaBuildLocalizations`);
  const english = (localizations.json.data ?? []).find((loc) => loc.attributes?.locale === 'en-US');
  if (english) {
    await call('PATCH', `/v1/betaBuildLocalizations/${english.id}`, {
      body: { data: { type: 'betaBuildLocalizations', id: english.id, attributes: { whatsNew: notes } } },
    });
  } else {
    await call('POST', '/v1/betaBuildLocalizations', {
      body: {
        data: {
          type: 'betaBuildLocalizations',
          attributes: { locale: 'en-US', whatsNew: notes },
          relationships: { build: { data: { type: 'builds', id: buildId } } },
        },
      },
    });
  }

  for (const group of chosen) {
    await call('POST', `/v1/betaGroups/${group.id}/relationships/builds`, {
      body: { data: [{ type: 'builds', id: buildId }] },
    });
  }

  // Apple answers 409 when this build is already waiting for or past review.
  const review = await call('POST', '/v1/betaAppReviewSubmissions', {
    body: {
      data: {
        type: 'betaAppReviewSubmissions',
        relationships: { build: { data: { type: 'builds', id: buildId } } },
      },
    },
    allow: [409],
  });

  return { buildId, groups: chosen.length, review: review.status === 409 ? 'already submitted' : 'submitted' };
}

function summary(lines) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, `${lines.join('\n')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const label = env.PLATFORM === 'macos' ? 'macOS' : 'iOS/iPadOS';
  const groups = parseGroups(env.TESTFLIGHT_EXTERNAL_GROUPS);
  const skip = (why) => {
    console.log(`::warning::${label} not sent to external testers: ${why}.`);
    summary([`## TestFlight external testing: ${label}`, '', `Skipped: ${why}.`]);
  };

  if (!env.ASC_KEY_ID || !env.ASC_PRIVATE_KEY) {
    skip('the App Store Connect API key secrets (ASC_KEY_ID, ASC_PRIVATE_KEY) are not set');
  } else if (groups.length === 0) {
    skip('the TESTFLIGHT_EXTERNAL_GROUPS variable names no group');
  } else {
    const key = { keyId: env.ASC_KEY_ID, issuerId: env.ASC_ISSUER_ID, privateKey: env.ASC_PRIVATE_KEY };
    const notes = whatToTest(JSON.parse(readFileSync(env.CHANGELOG, 'utf8')), env.BUILD_NUMBER);
    try {
      const result = await distribute({
        token: () => ascToken(key),
        bundleId: env.BUNDLE_ID,
        platform: env.PLATFORM,
        buildNumber: env.BUILD_NUMBER,
        groups,
        notes,
        timeoutMinutes: Number(env.TIMEOUT_MINUTES ?? 60),
      });
      console.log(`${label} build ${env.BUILD_NUMBER}: in ${result.groups} external group(s), review ${result.review}.`);
      summary([
        `## TestFlight external testing: ${label}`,
        '',
        `- Build: \`${env.BUILD_NUMBER}\``,
        `- External groups: **${result.groups}**`,
        `- Beta app review: **${result.review}**`,
        '',
        'Testers get the build once Apple approves it for external testing.',
      ]);
    } catch (error) {
      console.log(`::error::${label} was uploaded but not sent to external testers: ${error.message}`);
      summary([`## TestFlight external testing: ${label}`, '', `Failed: ${error.message}`]);
      process.exit(1);
    }
  }
}
