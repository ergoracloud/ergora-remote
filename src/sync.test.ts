// Tests for what sync.ts sends to the file index. Run with `npm test`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Fixture:
//   Code/
//     notes.txt               5 bytes
//     folder/
//     link-file.bin  -> Outside/big.bin
//     link-dir       -> Outside
//   Outside/big.bin           10,000 bytes
const tmp = mkdtempSync(join(tmpdir(), 'ergora-sync-'));
const at = (...parts: string[]) => join(tmp, ...parts);

mkdirSync(at('home'));
mkdirSync(at('Code', 'folder'), { recursive: true });
mkdirSync(at('Outside'));
writeFileSync(at('Code', 'notes.txt'), 'notes');
writeFileSync(at('Outside', 'big.bin'), Buffer.alloc(10_000));

// As in watcher.test.ts: linked folders are junctions, and linked files need
// Developer Mode on Windows, so the test is skipped if they can't be made.
let links = true;
try {
  symlinkSync(at('Outside', 'big.bin'), at('Code', 'link-file.bin'), 'file');
  symlinkSync(at('Outside'), at('Code', 'link-dir'), 'junction');
} catch {
  links = false;
}

// As soon as it loads, config.ts keeps its state file under the home folder and
// reads the API settings from the environment, so these are set before sync.ts
// is required. fetch is replaced below, so nothing is sent anywhere.
process.env.HOME = at('home');
process.env.USERPROFILE = at('home');
process.env.ERGORA_API_URL = 'http://127.0.0.1:9';
process.env.ERGORA_AGENT_TOKEN = 'test-token';
const { enqueueFileEvent } = require('./sync.js') as typeof import('./sync.js');

after(() => rmSync(tmp, { recursive: true, force: true }));

const skip = links ? false : 'cannot link files and folders here';

test('sends regular files only, and never the size of what a symlink points to', { skip, timeout: 10_000 }, async t => {
  const sent = new Promise<{ device_id: string; events: unknown[] }>(res => {
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      res(JSON.parse(init.body as string));
      return new Response('{"ok":true}');
    });
  });

  const mtime = new Date().toISOString();
  enqueueFileEvent({ type: 'add', path: at('Code', 'notes.txt'), timestamp: mtime });
  enqueueFileEvent({ type: 'add', path: at('Code', 'link-file.bin'), timestamp: mtime });
  enqueueFileEvent({ type: 'change', path: at('Code', 'link-file.bin'), timestamp: mtime });
  enqueueFileEvent({ type: 'add', path: at('Code', 'link-dir'), timestamp: mtime });
  enqueueFileEvent({ type: 'add', path: at('Code', 'folder'), timestamp: mtime });
  enqueueFileEvent({ type: 'add', path: at('Code', 'missing.txt'), timestamp: mtime });
  enqueueFileEvent({ type: 'unlink', path: at('Code', 'removed.txt'), timestamp: mtime });

  const body = await sent;
  assert.deepEqual(body.events, [
    { type: 'add', path: at('Code', 'notes.txt'), name: 'notes.txt', ext: '.txt', size: 5, is_text: true, mtime },
    { type: 'unlink', path: at('Code', 'removed.txt') },
  ]);
});
