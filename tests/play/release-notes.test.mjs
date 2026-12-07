import assert from 'node:assert/strict';
import test from 'node:test';

import { playReleaseNotes } from '../../scripts/play/release-notes.mjs';

const changelog = [
  { version: '3.0.0', build: 10301, highlights: ['First thing.', 'Second thing.'] },
  { version: '3.0.0', build: 10201, highlights: ['Older thing.'] },
];

test('lists the build highlights as bullets', () => {
  assert.equal(
    playReleaseNotes(changelog, '10301'),
    '• First thing.\n• Second thing.',
  );
});

test('uses only the matching build', () => {
  assert.equal(playReleaseNotes(changelog, '10201'), '• Older thing.');
});

test('falls back to a plain line when the build has no entry', () => {
  assert.equal(
    playReleaseNotes(changelog, '99901'),
    'Fixes and improvements.',
  );
});

test('stays inside the Play limit by dropping whole highlights', () => {
  const long = [{
    build: 1,
    highlights: ['a'.repeat(200), 'b'.repeat(200), 'c'.repeat(200)],
  }];
  const notes = playReleaseNotes(long, '1');
  assert.ok(notes.length <= 500, `${notes.length} characters`);
  assert.ok(notes.includes('b'.repeat(200)));
  assert.ok(!notes.includes('c'));
  assert.ok(notes.endsWith('• And more.'));
});

test('shortens a single highlight that is too long on its own', () => {
  const notes = playReleaseNotes([{ build: 1, highlights: ['x'.repeat(900)] }], '1');
  assert.equal(notes.length, 500);
  assert.ok(notes.endsWith('…'));
});
