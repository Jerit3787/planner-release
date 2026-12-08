import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  WHAT_TO_TEST_LIMIT,
  ascToken,
  distribute,
  parseGroups,
  whatToTest,
} from '../../scripts/testflight/external-testing.mjs';

const b64url = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

describe('App Store Connect API token', () => {
  it('is an ES256 JWT for the API key that lasts at most 20 minutes', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const token = ascToken({ keyId: 'KEY123', issuerId: 'issuer-uuid', privateKey: pem, now: 1_000_000 });
    const [header, payload, signature] = token.split('.');

    assert.deepEqual(b64url(header), { alg: 'ES256', kid: 'KEY123', typ: 'JWT' });
    assert.deepEqual(b64url(payload), {
      iss: 'issuer-uuid',
      iat: 1_000_000,
      exp: 1_000_000 + 1200,
      aud: 'appstoreconnect-v1',
    });
    assert.ok(
      verify(
        'sha256',
        Buffer.from(`${header}.${payload}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature, 'base64url'),
      ),
    );
  });
});

describe('App Store Connect individual API key token', () => {
  // Individual keys (Edit Profile → Individual API Key) have no issuer: the
  // token says sub "user" instead of iss.
  it('signs for the user instead of an issuer when there is no issuer id', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const token = ascToken({ keyId: 'KEY123', issuerId: '', privateKey: pem, now: 1_000_000 });
    const [header, payload, signature] = token.split('.');
    assert.deepEqual(b64url(payload), { sub: 'user', iat: 1_000_000, exp: 1_000_000 + 1200, aud: 'appstoreconnect-v1' });
    assert.ok(verify('sha256', Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  });
});

describe('What to Test', () => {
  it('lists the build changelog highlights within TestFlight limit', () => {
    const changelog = [
      { build: 10901, highlights: ['Duo fold split', 'Rail buttons'] },
      { build: 10801, highlights: ['Older'] },
    ];
    assert.equal(whatToTest(changelog, '10901'), '• Duo fold split\n• Rail buttons');
    assert.equal(whatToTest(changelog, '99'), 'Fixes and improvements.');
    assert.equal(WHAT_TO_TEST_LIMIT, 4000);
  });

  it('reads group names from a comma-separated list', () => {
    assert.deepEqual(parseGroups(' Friends ,Class of 2027,, '), ['Friends', 'Class of 2027']);
    assert.deepEqual(parseGroups(''), []);
    assert.deepEqual(parseGroups(undefined), []);
  });
});

/** A fake App Store Connect: routes keyed by "METHOD path", each a list of replies used in turn. */
function fakeAsc(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    const key = `${init.method ?? 'GET'} ${pathname}`;
    calls.push({ key, search, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers?.Authorization });
    const replies = routes[key];
    assert.ok(replies, `unexpected request ${key}`);
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    return {
      ok: reply.status < 300,
      status: reply.status,
      json: async () => reply.body ?? {},
    };
  };
  return { fetch, calls };
}

const build = (state) => ({ status: 200, body: { data: state ? [{ id: 'b1', attributes: { processingState: state } }] : [] } });
const groups = {
  status: 200,
  body: {
    data: [
      { id: 'g1', attributes: { name: 'Friends', isInternalGroup: false } },
      { id: 'g2', attributes: { name: 'Classmates', isInternalGroup: false } },
      { id: 'g3', attributes: { name: 'Team', isInternalGroup: true } },
    ],
  },
};

function baseRoutes(overrides = {}) {
  return {
    'GET /v1/apps': [{ status: 200, body: { data: [{ id: 'app1' }] } }],
    'GET /v1/builds': [build(null), build('PROCESSING'), build('VALID')],
    'GET /v1/builds/b1/betaBuildLocalizations': [{ status: 200, body: { data: [] } }],
    'POST /v1/betaBuildLocalizations': [{ status: 201 }],
    'GET /v1/betaGroups': [groups],
    'POST /v1/betaGroups/g1/relationships/builds': [{ status: 204 }],
    'POST /v1/betaGroups/g2/relationships/builds': [{ status: 204 }],
    'POST /v1/betaAppReviewSubmissions': [{ status: 201 }],
    ...overrides,
  };
}

const options = (fetch) => ({
  fetch,
  token: () => 'jwt',
  sleep: async () => {},
  bundleId: 'com.example.app',
  platform: 'ios',
  buildNumber: '10901',
  groups: ['Friends', 'Classmates'],
  notes: '• Duo fold split',
  pollSeconds: 0,
  timeoutMinutes: 1,
});

describe('external TestFlight distribution', () => {
  it('waits for processing, sets What to Test, adds the groups and submits for review', async () => {
    const { fetch, calls } = fakeAsc(baseRoutes());
    const result = await distribute(options(fetch));

    assert.deepEqual(result, { buildId: 'b1', groups: 2, review: 'submitted' });
    const keys = calls.map((c) => c.key);
    assert.equal(keys.filter((k) => k === 'GET /v1/builds').length, 3);
    const lookup = calls.find((c) => c.key === 'GET /v1/builds');
    const params = new URLSearchParams(lookup.search);
    assert.equal(params.get('filter[app]'), 'app1');
    assert.equal(params.get('filter[version]'), '10901');
    assert.equal(params.get('filter[preReleaseVersion.platform]'), 'IOS');
    assert.deepEqual(calls.find((c) => c.key === 'POST /v1/betaBuildLocalizations').body.data.attributes, {
      locale: 'en-US',
      whatsNew: '• Duo fold split',
    });
    assert.deepEqual(calls.find((c) => c.key === 'POST /v1/betaGroups/g1/relationships/builds').body, {
      data: [{ type: 'builds', id: 'b1' }],
    });
    assert.deepEqual(calls.at(-1).body.data.relationships.build.data, { type: 'builds', id: 'b1' });
    assert.ok(keys.indexOf('POST /v1/betaGroups/g2/relationships/builds') < keys.indexOf('POST /v1/betaAppReviewSubmissions'));
    assert.ok(calls.every((c) => c.auth === 'Bearer jwt'));
  });

  it('asks for the macOS build on Mac', async () => {
    const { fetch, calls } = fakeAsc(baseRoutes());
    await distribute({ ...options(fetch), platform: 'macos' });
    const params = new URLSearchParams(calls.find((c) => c.key === 'GET /v1/builds').search);
    assert.equal(params.get('filter[preReleaseVersion.platform]'), 'MAC_OS');
  });

  it('updates an existing What to Test instead of adding another', async () => {
    const { fetch, calls } = fakeAsc(
      baseRoutes({
        'GET /v1/builds/b1/betaBuildLocalizations': [
          { status: 200, body: { data: [{ id: 'loc1', attributes: { locale: 'en-US' } }] } },
        ],
        'PATCH /v1/betaBuildLocalizations/loc1': [{ status: 200 }],
      }),
    );
    await distribute(options(fetch));
    assert.equal(calls.find((c) => c.key === 'PATCH /v1/betaBuildLocalizations/loc1').body.data.attributes.whatsNew, '• Duo fold split');
    assert.ok(!calls.some((c) => c.key === 'POST /v1/betaBuildLocalizations'));
  });

  it('treats a build already in review as submitted', async () => {
    const { fetch } = fakeAsc(
      baseRoutes({ 'POST /v1/betaAppReviewSubmissions': [{ status: 409, body: { errors: [{ code: 'ENTITY_ERROR' }] } }] }),
    );
    assert.equal((await distribute(options(fetch))).review, 'already submitted');
  });

  it('refuses a group that is missing or internal, before touching the build', async () => {
    for (const name of ['Nobody', 'Team']) {
      const { fetch, calls } = fakeAsc(baseRoutes());
      await assert.rejects(distribute({ ...options(fetch), groups: [name] }), /1 external group\(s\) not found; the app has 2/);
      assert.ok(!calls.some((c) => c.key.startsWith('POST')));
    }
  });

  it('fails when Apple rejects the build in processing', async () => {
    const { fetch } = fakeAsc(baseRoutes({ 'GET /v1/builds': [build('INVALID')] }));
    await assert.rejects(distribute(options(fetch)), /processing ended INVALID/);
  });

  it('gives up when processing outlasts the timeout', async () => {
    const { fetch } = fakeAsc(baseRoutes({ 'GET /v1/builds': [build('PROCESSING')] }));
    let clock = 0;
    await assert.rejects(
      distribute({ ...options(fetch), now: () => clock, sleep: async () => { clock += 61_000; } }),
      /still processing after 1 minute/,
    );
  });

  it('reports API failures by status and error code only', async () => {
    const { fetch } = fakeAsc(
      baseRoutes({ 'GET /v1/apps': [{ status: 403, body: { errors: [{ code: 'FORBIDDEN_ERROR', detail: 'secret detail' }] } }] }),
    );
    await assert.rejects(distribute(options(fetch)), (error) => {
      assert.match(error.message, /GET \/v1\/apps → 403 FORBIDDEN_ERROR/);
      assert.doesNotMatch(error.message, /secret detail/);
      return true;
    });
  });
});

describe('TestFlight workflow external testing', () => {
  const workflow = readFileSync('.github/workflows/testflight.yml', 'utf8');

  it('offers external testing on dispatch, on by default', () => {
    const trigger = workflow.match(/^on:\n([\s\S]*?)^permissions:/m)[1];
    assert.match(trigger, /external_testing:\n\s+description: .+\n\s+required: false\n\s+default: true\n\s+type: boolean/);
  });

  for (const [platform, step] of [['ios', 'upload-ios'], ['macos', 'upload-macos']]) {
    it(`sends the ${platform} build to external groups only after its upload was accepted`, () => {
      const start = workflow.indexOf(`- name: Send ${platform === 'ios' ? 'iOS/iPadOS' : 'macOS'} to TestFlight external testers`);
      assert.notEqual(start, -1);
      assert.ok(start > workflow.indexOf(`id: ${step}`));
      const block = workflow.slice(start, workflow.indexOf('\n      - name:', start + 1));
      assert.match(block, new RegExp(`if: \\$\\{\\{ inputs\\.external_testing && steps\\.${step}\\.outputs\\.upload_status == 'accepted for processing' \\}\\}`));
      assert.match(block, /ASC_KEY_ID: \$\{\{ secrets\.ASC_KEY_ID \}\}/);
      assert.match(block, /ASC_ISSUER_ID: \$\{\{ secrets\.ASC_ISSUER_ID \}\}/);
      assert.match(block, /ASC_PRIVATE_KEY: \$\{\{ secrets\.ASC_PRIVATE_KEY \}\}/);
      assert.match(block, /TESTFLIGHT_EXTERNAL_GROUPS: \$\{\{ vars\.TESTFLIGHT_EXTERNAL_GROUPS \}\}/);
      assert.match(block, new RegExp(`PLATFORM: ${platform}\\b`));
      assert.match(block, /node scripts\/testflight\/external-testing\.mjs/);
      assert.match(block, /timeout-minutes: \d+/);
      assert.doesNotMatch(block, /echo[^\n]*ASC_PRIVATE_KEY/);
    });
  }
});
