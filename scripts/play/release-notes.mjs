// Writes the "What's new" text for a Google Play release from the app's own
// changelog (planner app/assets/changelog.json), so testers on Play read the
// same highlights as About → What's new in the app.
//
// Play allows 500 characters per language. Whole highlights are dropped from
// the end until the rest fits, with a closing "And more." when any were.
//
//   node scripts/play/release-notes.mjs <changelog.json> <build> <out-dir> <language>
//
// writes <out-dir>/whatsnew-<language>, the layout upload-google-play reads.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLAY_NOTES_LIMIT = 500;
const FALLBACK = 'Fixes and improvements.';
const MORE = '• And more.';

export function playReleaseNotes(changelog, build, limit = PLAY_NOTES_LIMIT) {
  const entry = changelog.find((item) => String(item.build) === String(build));
  const bullets = (entry?.highlights ?? [])
    .map((line) => String(line).trim())
    .filter(Boolean)
    .map((line) => `• ${line}`);
  if (bullets.length === 0) return FALLBACK;

  const all = bullets.join('\n');
  if (all.length <= limit) return all;

  const kept = [];
  for (const bullet of bullets) {
    const next = [...kept, bullet, MORE].join('\n');
    if (next.length > limit) break;
    kept.push(bullet);
  }
  if (kept.length > 0) return [...kept, MORE].join('\n');

  // Even the first highlight is too long on its own: cut it.
  return `${bullets[0].slice(0, limit - 1)}…`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [changelogPath, build, outDir, language] = process.argv.slice(2);
  if (!changelogPath || !build || !outDir || !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(language ?? '')) {
    process.stderr.write(
      'usage: release-notes.mjs <changelog.json> <build> <out-dir> <language, e.g. en-US>\n',
    );
    process.exit(1);
  }
  const notes = playReleaseNotes(JSON.parse(readFileSync(changelogPath, 'utf8')), build);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `whatsnew-${language}`), `${notes}\n`);
  process.stdout.write(`${notes}\n`);
}
