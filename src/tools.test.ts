// Tests for the mounted-path checks in tools.ts. Run with `npm test`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join, sep } from 'node:path';

// Fixture:
//   Code/                 mounted
//     notes.txt
//     sub/deep.txt
//     link-inside-dir  -> Code/sub
//     link-out-dir     -> Code-private
//     link-dangling    -> Code-private/gone (missing)
//     link-case        -> code (only where names are case-sensitive)
//     link-inside      -> Code/sub/deep.txt
//     link-out         -> Code-private/secret.txt
//   Code-private/secret.txt, Codebase/x.txt, code/x.txt, outside.txt   not mounted
//   Docs              -> Docs-target   mounted, through a link
//   Docs-target/report.md
const tmp = mkdtempSync(join(tmpdir(), 'ergora-tools-'));
const at = (...parts: string[]) => join(tmp, ...parts);

mkdirSync(at('home'));
mkdirSync(at('Code', 'sub'), { recursive: true });
mkdirSync(at('Code-private'));
mkdirSync(at('Codebase'));
mkdirSync(at('Docs-target'));
writeFileSync(at('Code', 'notes.txt'), 'notes');
writeFileSync(at('Code', 'sub', 'deep.txt'), 'deep');
writeFileSync(at('Code-private', 'secret.txt'), 'secret');
writeFileSync(at('Codebase', 'x.txt'), 'x');
writeFileSync(at('outside.txt'), 'outside');
writeFileSync(at('Docs-target', 'report.md'), 'report');

// Where names are case-sensitive, code/ is a different folder from Code/.
let caseSensitive = true;
try { mkdirSync(at('code')); } catch { caseSensitive = false; }
if (caseSensitive) writeFileSync(at('code', 'x.txt'), 'x');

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
  [at('Code', 'sub'), at('Code', 'link-inside-dir')],
  [at('Code-private'), at('Code', 'link-out-dir')],
  [at('Code-private', 'gone'), at('Code', 'link-dangling')],
  [at('Docs-target'), at('Docs')],
  ...(caseSensitive ? [[at('code'), at('Code', 'link-case')] as [string, string]] : []),
], 'junction');
const fileLinks = makeLinks([
  [at('Code', 'sub', 'deep.txt'), at('Code', 'link-inside')],
  [at('Code-private', 'secret.txt'), at('Code', 'link-out')],
], 'file');
const needsDirLinks = { skip: dirLinks ? false : 'cannot link folders here' };
const needsFileLinks = { skip: fileLinks ? false : 'cannot link files here' };

// config.ts reads MOUNTED_PATHS and keeps its state file under the home folder
// as soon as it loads, so both are set before tools.ts is required.
process.env.HOME = at('home');
process.env.USERPROFILE = at('home');
process.env.MOUNTED_PATHS = `${at('Code')},${at('Docs')}`;
const { isWithin, findFiles, listFolder, readFile } = require('./tools.js') as typeof import('./tools.js');

after(() => rmSync(tmp, { recursive: true, force: true }));

const denied = { message: /^Access denied: / };
const notFound = { message: /^Not found: / };

test('isWithin compares whole path segments', () => {
  const p = path.posix;
  assert.equal(isWithin('/u/Code', '/u/Code', false, p), true);
  assert.equal(isWithin('/u/Code', '/u/Code/', false, p), true);
  assert.equal(isWithin('/u/Code', '/u/Code/a/b.txt', false, p), true);
  assert.equal(isWithin('/u/Code', '/u/Code/..hidden/x', false, p), true);
  assert.equal(isWithin('/', '/etc/hosts', false, p), true);
  assert.equal(isWithin('/u/Code', '/u/Code-private/x', false, p), false);
  assert.equal(isWithin('/u/Code', '/u/Codebase/x', false, p), false);
  assert.equal(isWithin('/u/Code', '/u', false, p), false);
  assert.equal(isWithin('/u/Code', '/u/code/x', false, p), false);
  assert.equal(isWithin('/u/Code', '/u/code/x', true, p), true);
});

test('isWithin on Windows paths', () => {
  const w = path.win32;
  assert.equal(isWithin('C:\\Users\\You\\Code', 'c:\\users\\you\\code\\a.txt', true, w), true);
  assert.equal(isWithin('C:\\Users\\You\\Code', 'C:\\USERS\\YOU\\CODE', true, w), true);
  assert.equal(isWithin('C:\\Users\\You\\Code', 'C:/Users/You/Code/a.txt', false, w), true);
  assert.equal(isWithin('C:\\', 'C:\\a.txt', false, w), true);
  assert.equal(isWithin('C:\\Users\\You\\Code', 'C:\\Users\\You\\code\\a.txt', false, w), false);
  assert.equal(isWithin('C:\\x\\Work', 'C:\\x\\Wor\u212A\\a.txt', false, w), false);
  for (const ignoreCase of [false, true]) {
    assert.equal(isWithin('C:\\Code', 'C:\\Code-private\\x', ignoreCase, w), false);
    assert.equal(isWithin('C:\\Code', 'D:\\Code\\x', ignoreCase, w), false);
    assert.equal(isWithin('\\\\server\\share\\Code', 'C:\\Code\\x', ignoreCase, w), false);
    assert.equal(isWithin('\\\\server\\share', '\\\\server\\shared\\x', ignoreCase, w), false);
  }
});

test('the mounted folder itself is allowed', () => {
  assert.deepEqual(listFolder(at('Code')).map(e => e.name).sort(), fs.readdirSync(at('Code')).sort());
  assert.ok(listFolder(at('Code') + sep).some(e => e.name === 'notes.txt'));
  assert.throws(() => readFile(at('Code')), { message: `Not a file: ${at('Code')}` });
});

test('folders that only share a name prefix are denied', () => {
  assert.throws(() => readFile(at('Code-private', 'secret.txt')), denied);
  assert.throws(() => listFolder(at('Codebase')), denied);
  assert.throws(() => findFiles('x', at('Codebase')), denied);
});

test('.. cannot climb out of a mounted folder', () => {
  assert.equal(readFile(at('Code', 'sub', '..', 'notes.txt')), 'notes');
  assert.throws(() => readFile(at('Code', '..', 'outside.txt')), denied);
  assert.throws(() => readFile(at('Code', 'sub', '..', '..', 'Code-private', 'secret.txt')), denied);
  assert.throws(() => listFolder(at('Code', '..')), denied);
});

test('missing or malformed paths', () => {
  assert.throws(() => readFile(at('Code', 'missing.txt')), notFound);
  assert.throws(() => listFolder(at('Code', 'missing', 'deeper')), notFound);
  assert.throws(() => readFile(at('Code', 'notes.txt', 'deeper')), notFound);
  assert.throws(() => readFile(at('Code', 'notes.txt\0')), { message: /^Cannot access / });
  assert.throws(() => readFile(at('missing', 'x.txt')), denied);
  assert.throws(() => readFile(at('outside.txt\0')), denied);
  assert.throws(() => readFile(''), { message: 'A path is required' });
  assert.throws(() => listFolder(undefined as unknown as string), { message: 'A path is required' });
});

test('paths outside the mounts are never looked up on disk', () => {
  const looked: string[] = [];
  const native = fs.realpathSync.native;
  fs.realpathSync.native = ((p: fs.PathLike) => {
    looked.push(String(p));
    return native(p);
  }) as typeof native;
  try {
    assert.throws(() => readFile('//elsewhere/share/x.txt'), denied);
    assert.throws(() => readFile(at('Code-private', 'secret.txt')), denied);
    assert.throws(() => listFolder(at('Code', '..', 'Codebase')), denied);
    assert.throws(() => findFiles('x', at('outside.txt')), denied);
  } finally {
    fs.realpathSync.native = native;
  }
  // A mounted folder is looked up on every call until it resolves (Docs can't
  // when links can't be made), so those lookups are left out here.
  assert.deepEqual(looked.filter(p => p !== at('Code') && p !== at('Docs')), []);
});

test('a linked folder that leads out of the mount is not followed', needsDirLinks, () => {
  assert.throws(() => readFile(at('Code', 'link-out-dir', 'secret.txt')), denied);
  assert.throws(() => readFile(at('Code', 'link-out-dir', 'missing.txt')), denied);
  assert.throws(() => listFolder(at('Code', 'link-out-dir')), denied);
  assert.throws(() => findFiles('secret', at('Code', 'link-out-dir')), denied);
  assert.deepEqual(findFiles('secret'), []);
  assert.equal(listFolder(at('Code')).find(e => e.name === 'link-out-dir')?.type, 'link');
});

test('a dangling link is not found and never opened', needsDirLinks, () => {
  assert.throws(() => readFile(at('Code', 'link-dangling')), notFound);
  assert.throws(() => listFolder(at('Code', 'link-dangling')), notFound);
});

const needsCaseLink = { skip: !dirLinks ? needsDirLinks.skip : caseSensitive ? false : 'names are not case-sensitive here' };

test('a link to a folder whose name differs only by case leads out', needsCaseLink, () => {
  assert.throws(() => readFile(at('Code', 'link-case', 'x.txt')), denied);
  assert.throws(() => listFolder(at('Code', 'link-case')), denied);
});

test('a linked file that leads out of the mount is not followed', needsFileLinks, () => {
  assert.throws(() => readFile(at('Code', 'link-out')), denied);
  assert.equal(listFolder(at('Code')).find(e => e.name === 'link-out')?.type, 'link');
});

test('a linked folder that stays inside the mount works', needsDirLinks, () => {
  assert.equal(readFile(at('Code', 'link-inside-dir', 'deep.txt')), 'deep');
  assert.deepEqual(listFolder(at('Code', 'link-inside-dir')).map(e => e.name), ['deep.txt']);
  const [hit, ...rest] = findFiles('deep', at('Code', 'link-inside-dir'));
  assert.equal(rest.length, 0);
  assert.equal(hit.path, at('Code', 'link-inside-dir', 'deep.txt'));
  assert.equal(hit.relativePath, 'deep.txt');
});

test('a linked file that stays inside the mount works', needsFileLinks, () => {
  assert.equal(readFile(at('Code', 'link-inside')), 'deep');
});

test('find_files skips links rather than following or reporting them', needsDirLinks, () => {
  const hits = findFiles('deep');
  assert.deepEqual(hits.map(h => [h.path, h.relativePath]), [[at('Code', 'sub', 'deep.txt'), join('sub', 'deep.txt')]]);
  assert.deepEqual(findFiles('link'), []);
});

test('a mounted folder that is itself a link is reported as configured', needsDirLinks, () => {
  assert.equal(readFile(at('Docs', 'report.md')), 'report');
  assert.equal(readFile(at('Docs-target', 'report.md')), 'report');
  const hits = findFiles('report');
  assert.deepEqual(hits.map(h => [h.path, h.relativePath]), [[at('Docs', 'report.md'), 'report.md']]);
  // Errors name the path as requested, not where the link leads.
  assert.throws(() => listFolder(at('Docs', 'report.md')), { message: `Not a folder: ${at('Docs', 'report.md')}` });
  assert.throws(() => readFile(at('Docs')), { message: `Not a file: ${at('Docs')}` });
});
