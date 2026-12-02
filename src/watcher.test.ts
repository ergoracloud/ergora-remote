// Tests for the file watcher. Run with `npm test`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { FileEvent } from './watcher.js';

// Fixture:
//   Code/                     mounted, and listed a second time with a trailing separator
//     sub/                    also mounted on its own
//     .cfg/                   also mounted on its own, though it is a dot-folder
//     gone/inner/g.txt        removed whole during a test
//     swap/old.txt            swapped for a link to Outside during a test
//     moved/m.txt             moved to Outside during a test, with a link left in its place
//     a\b/inside.txt          swapped for a link to Outside during a test (not on Windows)
//     link-in       -> Code/sub
//     link-out      -> Outside
//     file-out.pdf  -> Outside/existing.pdf
//   Outside/existing.pdf      not mounted
//   Notes         -> .store/notes   mounted, through a link into a dot-folder
//   Later/                    mounted, created during a test
const tmp = mkdtempSync(join(tmpdir(), 'ergora-watcher-'));
const at = (...parts: string[]) => join(tmp, ...parts);
const backslashes = process.platform !== 'win32';

mkdirSync(at('home'));
mkdirSync(at('Code', 'sub'), { recursive: true });
mkdirSync(at('Code', 'gone', 'inner'), { recursive: true });
mkdirSync(at('Code', 'swap'));
mkdirSync(at('Code', 'moved'));
mkdirSync(at('Code', '.cfg'));
mkdirSync(at('Outside'));
mkdirSync(at('.store', 'notes'), { recursive: true });
writeFileSync(at('Code', 'gone', 'inner', 'g.txt'), 'g');
writeFileSync(at('Code', 'swap', 'old.txt'), 'old');
writeFileSync(at('Code', 'moved', 'm.txt'), 'm');
writeFileSync(at('Outside', 'existing.pdf'), 'existing');
if (backslashes) {
  mkdirSync(at('Code', 'a\\b'));
  writeFileSync(at('Code', 'a\\b', 'inside.txt'), 'inside');
}

// Linked folders are made as junctions, which Windows allows anyone to create.
// Linked files need Developer Mode there. Tests that need either kind are
// skipped when it can't be made. Elsewhere the type is ignored.
function makeLinks(links: [target: string, link: string][], type: 'junction' | 'file'): boolean {
  try {
    for (const [target, link] of links) symlinkSync(target, link, type);
    return true;
  } catch {
    return false;
  }
}
const dirLinks = makeLinks([
  [at('Code', 'sub'), at('Code', 'link-in')],
  [at('Outside'), at('Code', 'link-out')],
  [at('.store', 'notes'), at('Notes')],
], 'junction');
const fileLinks = makeLinks([[at('Outside', 'existing.pdf'), at('Code', 'file-out.pdf')]], 'file');
const needsDirLinks = { skip: dirLinks ? false : 'cannot link folders here' };
const needsLinks = { skip: dirLinks && fileLinks ? false : 'cannot link files and folders here' };
const needsBackslashes = { skip: backslashes && dirLinks ? false : 'needs backslashes in names, and linked folders' };

// config.ts reads MOUNTED_PATHS and keeps its state file under the home folder
// as soon as it loads, so both are set before watcher.ts is required.
process.env.HOME = at('home');
process.env.USERPROFILE = at('home');
process.env.MOUNTED_PATHS = [at('Code'), at('Code') + sep, at('Code', 'sub'), at('Code', '.cfg'), at('Notes'), at('Later')].join(',');
const watcher = require('./watcher.js') as typeof import('./watcher.js');

const events: FileEvent[] = [];
const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));
const inside = (folder: string, path: string) => path.startsWith(folder + sep);
const count = (type: FileEvent['type'], path: string) => events.filter(e => e.type === type && e.path === path).length;

// Waits for the watcher to report this event.
async function expectEvent(type: FileEvent['type'], path: string): Promise<void> {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await sleep(25)) {
    if (count(type, path) > 0) return;
  }
  assert.fail(`No ${type} event for ${path}. Saw: ${JSON.stringify(events)}`);
}

// Writes a new file and waits for it to be reported. A file is reported once it
// has been still for a second, so by then any event for a change made before
// this has normally arrived too. The tests that check that nothing was
// reported rely on that.
let markers = 0;
async function settle(): Promise<void> {
  await sleep(250);
  const marker = at('Code', `marker-${++markers}.txt`);
  writeFileSync(marker, 'marker');
  await expectEvent('add', marker);
}

before(async () => {
  watcher.onFileEvent(e => events.push(e));
  await watcher.startWatcher();
});

after(() => {
  watcher.stopWatcher();
  rmSync(tmp, { recursive: true, force: true });
});

test('reports files added, changed and removed inside a mounted folder, once each', async () => {
  // In Code/sub, which is mounted on its own as well as inside Code.
  const file = at('Code', 'sub', 'a.txt');
  writeFileSync(file, 'a');
  await expectEvent('add', file);
  appendFileSync(file, 'more');
  await expectEvent('change', file);
  unlinkSync(file);
  await expectEvent('unlink', file);
  await settle();
  assert.deepEqual([count('add', file), count('change', file), count('unlink', file)], [1, 1, 1]);
});

test('reports the files in a removed folder as removed', async () => {
  rmSync(at('Code', 'gone'), { recursive: true });
  await expectEvent('unlink', at('Code', 'gone', 'inner', 'g.txt'));
});

test('skips dotfiles and node_modules inside a mounted folder', async () => {
  mkdirSync(at('Code', 'node_modules'));
  writeFileSync(at('Code', 'node_modules', 'x.js'), 'x');
  writeFileSync(at('Code', '.hidden.txt'), 'h');
  await settle();
  assert.deepEqual(events.filter(e => /node_modules|\.hidden/.test(e.path)), []);
});

test('watches a dot-folder that is mounted on its own', async () => {
  writeFileSync(at('Code', '.cfg', 'c.txt'), 'c');
  await expectEvent('add', at('Code', '.cfg', 'c.txt'));
});

test('reports a folder mounted through a symlink under the path it was mounted by', needsDirLinks, async () => {
  writeFileSync(at('Notes', 'n.txt'), 'n');
  await expectEvent('add', at('Notes', 'n.txt'));
  assert.deepEqual(events.filter(e => e.path.includes('.store')), []);
});

test('picks up a mounted folder that is created after watching starts', async () => {
  mkdirSync(at('Later'));
  await sleep(500);
  writeFileSync(at('Later', 'l.txt'), 'l');
  await expectEvent('add', at('Later', 'l.txt'));
});

test('does not follow a symlink to a folder inside a mounted folder', needsDirLinks, async () => {
  writeFileSync(at('Code', 'sub', 'b.txt'), 'b');
  await expectEvent('add', at('Code', 'sub', 'b.txt'));
  await settle();
  assert.deepEqual(events.filter(e => inside(at('Code', 'link-in'), e.path)), []);
});

test('reports nothing reached through a symlink that leads out of a mounted folder', needsLinks, async () => {
  writeFileSync(at('Outside', 'new.txt'), 'new');
  appendFileSync(at('Outside', 'existing.pdf'), 'more');
  await settle();
  const links = [at('Code', 'link-out'), at('Code', 'file-out.pdf')];
  assert.deepEqual(events.filter(e =>
    inside(at('Outside'), e.path) ||
    inside(at('Code', 'link-out'), e.path) ||
    (links.includes(e.path) && e.type !== 'unlink')), []);

  // Removing the link must not report the names of the files behind it.
  unlinkSync(at('Code', 'link-out'));
  await settle();
  assert.deepEqual(events.filter(e => inside(at('Code', 'link-out'), e.path)), []);
});

test('reports nothing from a folder swapped for a symlink while it is watched', needsDirLinks, async () => {
  const swap = at('Code', 'swap');
  rmSync(swap, { recursive: true });
  symlinkSync(at('Outside'), swap, 'junction');
  writeFileSync(at('Outside', 'after-swap.txt'), 'after');
  appendFileSync(at('Outside', 'existing.pdf'), 'more');
  await settle();
  unlinkSync(swap);
  await settle();
  // Only old.txt was ever inside the swapped folder.
  assert.deepEqual(events.filter(e => inside(swap, e.path) && e.path !== join(swap, 'old.txt')), []);
});

test('reports nothing from a folder moved out, with a symlink left in its place', needsDirLinks, async () => {
  const moved = at('Code', 'moved');
  renameSync(moved, at('Outside', 'moved'));
  symlinkSync(at('Outside', 'moved'), moved, 'junction');
  await sleep(250);
  appendFileSync(at('Outside', 'moved', 'm.txt'), 'more');
  writeFileSync(at('Outside', 'moved', 'n.txt'), 'new');
  await settle();
  assert.deepEqual(events.filter(e => inside(moved, e.path) && e.type !== 'unlink'), []);
});

test('reports nothing from a folder with a backslash in its name swapped for a symlink', needsBackslashes, async () => {
  const folder = at('Code', 'a\\b');
  rmSync(folder, { recursive: true });
  symlinkSync(at('Outside'), folder, 'junction');
  writeFileSync(at('Outside', 'backslash.txt'), 'b');
  await settle();
  unlinkSync(folder);
  await settle();
  // Only inside.txt was ever inside the swapped folder.
  assert.deepEqual(events.filter(e => inside(folder, e.path) && e.path !== join(folder, 'inside.txt')), []);
});
