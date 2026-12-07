import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const workflow = JSON.parse(
  execFileSync(
    'ruby',
    [
      '-e',
      'require "json"; require "yaml"; puts JSON.generate(YAML.load_file(ARGV.fetch(0), aliases: true))',
      '.github/workflows/android.yml',
    ],
    { encoding: 'utf8' },
  ),
);
const source = readFileSync('.github/workflows/android.yml', 'utf8');

const trigger = workflow.on ?? workflow[true];
const job = workflow.jobs?.build;
const steps = job?.steps ?? [];
const stepIndex = (name) => {
  const index = steps.findIndex((step) => step.name === name);
  assert.notEqual(index, -1, `missing step ${name}`);
  return index;
};
const script = (name) => steps[stepIndex(name)].run;

describe('Android release workflow contract', () => {
  it('is dispatch-only with the exact source commit and one build number', () => {
    assert.deepEqual(Object.keys(trigger), ['workflow_dispatch']);
    for (const input of ['source_sha', 'build_number']) {
      assert.equal(trigger.workflow_dispatch.inputs[input].required, true);
      assert.equal(trigger.workflow_dispatch.inputs[input].type, 'string');
    }
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.equal(workflow.concurrency.group, 'android-release');
    assert.equal(workflow.concurrency['cancel-in-progress'], false);
  });

  it('checks every setting and signing secret before checkout or build', () => {
    const check = script('Check the build settings are present');
    assert.equal(stepIndex('Check the build settings are present'), 0);
    for (const name of [
      'POWERSYNC_URL',
      'WORKER_URL',
      'GOOGLE_WEB_CLIENT_ID',
      'PLANNER_APPLE_SERVICES_ID',
      'PLANNER_APPCHECK_SITE_KEY',
      'PASSKEY_ANDROID_SHA256',
    ]) {
      assert.match(check, new RegExp(`\\b${name}\\b`));
      assert.equal(job.env[name], `\${{ vars.${name} }}`);
    }
    for (const name of [
      'ANDROID_KEYSTORE_BASE64',
      'ANDROID_KEYSTORE_PASSWORD',
      'ANDROID_KEY_ALIAS',
      'ANDROID_KEY_PASSWORD',
    ]) {
      assert.match(check, new RegExp(`\\b${name}\\b`));
    }
    assert.match(check, /\^\[0-9a-f\]\{40\}\$/);
    assert.match(check, /\^\[1-9\]\[0-9\]\{0,8\}\$/);
    // The keystore's presence is checked without the secret itself in the step.
    assert.equal(
      steps[0].env.HAS_ANDROID_KEYSTORE,
      "${{ secrets.ANDROID_KEYSTORE_BASE64 != '' }}",
    );
  });

  it('builds the exact private commit with the production Android policy', () => {
    const checkout = steps.find((step) => step.with?.repository === 'Jerit3787/planner');
    assert.equal(checkout.with.ref, '${{ inputs.source_sha }}');
    assert.equal(checkout.with['persist-credentials'], false);

    const policyIndex = stepIndex('Validate the production Android release policy');
    assert.ok(policyIndex < stepIndex('Build the signed Android App Bundle'));
    const policy = steps[policyIndex];
    assert.equal(policy['working-directory'], 'planner');
    assert.match(policy.run, /release-policy\.mjs --environment prod --target android/);
    assert.equal(policy.env.PASSKEYS_ENABLED, 'true');
    assert.equal(policy.env.PASSKEYS_PLATFORMS, 'web,android,windows,linux');
    assert.equal(policy.env.PASSKEY_WEB_HOST, 'dev.planner.danplace.tech');
    assert.equal(
      policy.env.PASSKEY_ANDROID_SHA256,
      '${{ vars.PASSKEY_ANDROID_SHA256 }}',
    );

    const flutter = steps.find((step) => step.uses === 'subosito/flutter-action@v2.23.0');
    assert.equal(flutter.with['flutter-version'], '3.50.1');
    assert.equal(flutter.with.cache, true);
  });

  it('signs the release bundle with the existing Android keystore', () => {
    const install = stepIndex('Install the Android upload keystore');
    const build = stepIndex('Build the signed Android App Bundle');
    assert.ok(install < build);
    assert.match(
      script('Install the Android upload keystore'),
      /base64 -d > planner\/docs\/upload-keystore\.jks/,
    );

    const buildStep = steps[build];
    assert.equal(buildStep['working-directory'], 'planner/app');
    assert.equal(buildStep.env.USE_UPLOAD_KEYSTORE, 'true');
    assert.equal(buildStep.env.KEYSTORE_PASSWORD, '${{ secrets.ANDROID_KEYSTORE_PASSWORD }}');
    assert.equal(buildStep.env.UPLOAD_KEYSTORE_PASSWORD, '${{ secrets.ANDROID_KEYSTORE_PASSWORD }}');
    assert.equal(buildStep.env.UPLOAD_KEY_ALIAS, '${{ secrets.ANDROID_KEY_ALIAS }}');
    assert.equal(buildStep.env.UPLOAD_KEY_PASSWORD, '${{ secrets.ANDROID_KEY_PASSWORD }}');
    for (const flag of [
      'flutter build appbundle --release',
      '--build-name "$APP_VERSION"',
      '--build-number "$BUILD_NUMBER"',
      '--dart-define=PLANNER_ENV=prod',
      '--dart-define="POWERSYNC_URL=$POWERSYNC_URL"',
      '--dart-define="WORKER_URL=$WORKER_URL"',
      '--dart-define="GOOGLE_WEB_CLIENT_ID=$GOOGLE_WEB_CLIENT_ID"',
      '--dart-define="PLANNER_APPLE_SERVICES_ID=$PLANNER_APPLE_SERVICES_ID"',
      '--dart-define="PLANNER_APPCHECK_SITE_KEY=$PLANNER_APPCHECK_SITE_KEY"',
      '--dart-define=PASSKEYS_ENABLED=true',
      '--dart-define=PASSKEY_RP_ID=planner.danplace.tech',
      '--dart-define=PASSKEY_WEB_HOST=dev.planner.danplace.tech',
    ]) {
      assert.ok(buildStep.run.includes(flag), `Android build must pass ${flag}`);
    }
  });

  it('uploads exactly one checksummed AAB and removes the keystore', () => {
    const collect = script('Collect the signed App Bundle');
    assert.match(collect, /bundle\/release\/app-release\.aab/);
    assert.match(collect, /sha256sum/);
    assert.match(collect, /keytool -printcert -jarfile/);
    assert.match(collect, /AAB upload certificate SHA-256/);

    const upload = steps[stepIndex('Upload the signed App Bundle')];
    assert.equal(upload.uses, 'actions/upload-artifact@v7');
    assert.equal(upload.with.name, 'android-aab');
    assert.match(upload.with.path, /dist\/\*\.aab/);
    assert.equal(upload.with['if-no-files-found'], 'error');

    const cleanup = steps[stepIndex('Remove the Android upload keystore')];
    assert.equal(cleanup.if, 'always()');
    assert.match(cleanup.run, /rm -f planner\/docs\/upload-keystore\.jks/);
    assert.doesNotMatch(source, /gh release/);
  });

  it('rolls the bundle out to Play closed testing once a service account is set', () => {
    // The artifact is kept first, so a Play failure never loses the build.
    const publishIndex = stepIndex('Publish to closed testing on Google Play');
    assert.ok(publishIndex > stepIndex('Upload the signed App Bundle'));
    assert.ok(publishIndex < stepIndex('Remove the Android upload keystore'));

    // Gated on the secret's presence, without the secret in the condition.
    assert.equal(
      job.env.HAS_PLAY_SERVICE_ACCOUNT,
      "${{ secrets.PLAY_SERVICE_ACCOUNT_JSON != '' }}",
    );
    const publish = steps[publishIndex];
    assert.equal(publish.if, "env.HAS_PLAY_SERVICE_ACCOUNT == 'true'");
    // Pinned to a commit: this step holds the Play credential.
    assert.equal(
      publish.uses,
      'r0adkll/upload-google-play@e738b9dd8f2476ea806d921b64aacd24f34515a5',
    );
    assert.equal(publish.with.serviceAccountJsonPlainText, '${{ secrets.PLAY_SERVICE_ACCOUNT_JSON }}');
    assert.equal(publish.with.packageName, 'com.danishstudioproduction.planner');
    assert.equal(publish.with.track, 'alpha');
    assert.equal(publish.with.status, 'completed');
    assert.match(publish.with.releaseFiles, /dist\/\*\.aab/);
    assert.equal(
      publish.with.releaseName,
      '${{ inputs.build_number }} (${{ steps.version.outputs.app_version }})',
    );
    assert.equal(publish.with.whatsNewDirectory, 'play-notes');

    // Release notes come from the app's changelog for this build.
    const notes = script('Write the Play release notes');
    assert.ok(stepIndex('Write the Play release notes') < publishIndex);
    assert.match(notes, /release\/scripts\/play\/release-notes\.mjs/);
    assert.match(notes, /planner\/app\/assets\/changelog\.json/);
    assert.match(notes, /play-notes/);

    // Without the secret the run says so instead of failing.
    const skipped = steps[stepIndex('Note that Play publishing is not set up')];
    assert.equal(skipped.if, "env.HAS_PLAY_SERVICE_ACCOUNT != 'true'");
    assert.match(skipped.run, /GITHUB_STEP_SUMMARY/);
  });
});
