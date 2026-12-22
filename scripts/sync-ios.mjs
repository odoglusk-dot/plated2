#!/usr/bin/env node
// Copies the web app's pages/assets into www/ — the Capacitor iOS wrapper's
// web dir — before `npx cap sync ios` picks them up. Run via `npm run
// sync:ios`, never by hand; add a new path here whenever a page gains a
// new asset reference, same rule as updating index.html's own <link>/<img>
// tags.
import { cpSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url))); // repo root
const www = join(root, 'www');

// Every page the app itself navigates to or links out to — NOT admin.html
// (a separate internal tool, never opened from inside the consumer app).
// wake-word.js/speech-interface.js are ES modules index.html imports
// directly (the voice logger) — missing either one fails that import,
// which fails the whole inline <script type="module">, which never
// resolves bootstrapApp() and leaves the app stuck on the loading screen.
const FILES = [
  'index.html', 'manifest.json',
  'privacy.html', 'terms.html', 'support.html', 'auth-callback.html',
  'wake-word.js', 'speech-interface.js',
  // Landing screen's screenshot row (#landingScreen) - shown on native too,
  // for any session-less user (signed out, fresh install), not just on web.
  'screenshot-dashboard.png', 'screenshot-log.png', 'screenshot-training.png',
];
// vendor/ holds the self-hosted JS bundles and font files (pre-launch fix —
// see vendor/README.md) that used to be loaded live from esm.sh/jsdelivr/
// Google Fonts at runtime.
const DIRS = ['icons', 'vendor'];
// index.html is the shell; these are the ES modules it imports directly at
// module scope. Either kind missing is fatal: a missing import fails the
// whole inline <script type="module">, same as a missing shell.
const REQUIRED = new Set(['index.html', 'wake-word.js', 'speech-interface.js']);

mkdirSync(www, { recursive: true });

let missingRequired = false;
for (const file of FILES) {
  const src = join(root, file);
  if (!existsSync(src)) {
    const required = REQUIRED.has(file);
    console[required ? 'error' : 'warn'](`sync:ios — ${required ? 'MISSING REQUIRED FILE' : 'skipping missing file'}: ${file}`);
    if (required) missingRequired = true;
    continue;
  }
  cpSync(src, join(www, file));
  console.log(`copied ${file}`);
}

for (const dir of DIRS) {
  const src = join(root, dir);
  if (!existsSync(src)) { console.warn(`sync:ios — skipping missing dir: ${dir}`); continue; }
  cpSync(src, join(www, dir), { recursive: true });
  console.log(`copied ${dir}/`);
}

// Fail loudly rather than silently syncing a stale/incomplete www/ into the
// iOS build — a missing required file here means the app would ship broken
// or empty.
if (missingRequired || !existsSync(join(www, 'index.html'))) {
  console.error('sync:ios — a required file is missing after copy. Aborting before `cap sync`.');
  process.exit(1);
}

console.log('www/ is up to date.');
