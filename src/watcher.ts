import chokidar, { FSWatcher } from 'chokidar';
import { existsSync, lstatSync, realpathSync, Stats } from 'fs';
import { basename, dirname, join, resolve, sep } from 'path';
import { config } from './config.js';

export interface FileEvent {
  type: 'add' | 'change' | 'unlink';
  path: string;
  timestamp: string;
}

type EventCallback = (event: FileEvent) => void;

let watcher: FSWatcher | null = null;
let ready: Promise<void> = Promise.resolve();
const listeners: EventCallback[] = [];

// Matched against a path's place inside its mounted folder, not the whole
// path, so a mounted folder that is itself under a dot-folder is still watched.
const IGNORED = [
  /(^|[/\\])\../,        // dotfiles
  /node_modules/,
  /\.git/,
  /\.DS_Store/,
];

// A mounted folder: as configured, which is how its files are reported, and
// where it really is on disk, which is what is watched.
interface Mount {
  shown: string;
  real: string;
}

// True when target is root itself or inside it. Compares whole path segments,
// so /a/Code-private is not inside /a/Code. Both must be absolute and in the
// same form: here both come from realpath, or from chokidar building on it.
function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

// Where a path leads now: the longest part of it that can be resolved, with
// every symlink in that part resolved, and the rest put back on the end as it
// was written. The rest is usually a file or folder that has been removed.
function realLocation(p: string): string {
  const rest: string[] = [];
  let at = p;
  for (;;) {
    try {
      return join(realpathSync.native(at), ...rest);
    } catch (err) {
      const up = dirname(at);
      if (up === at) throw err;
      rest.unshift(basename(at));
      at = up;
    }
  }
}

// The mounted folders. Each is resolved once, so a mounted symlink that is
// re-pointed takes effect when the agent restarts. A folder that doesn't exist
// yet is watched for where it would be. If it is then created as a folder, as
// long as the folder above it exists, it is picked up; otherwise it is picked
// up when the agent restarts.
function resolveMounts(): Mount[] {
  const list: Mount[] = [];
  for (const mp of config.mountedPaths) {
    const shown = resolve(mp);
    let real: string;
    try {
      real = realLocation(shown);
    } catch (err) {
      console.error(`[watcher] Not watching ${shown}: ${(err as Error).message}`);
      continue;
    }
    if (!list.some(m => m.real === real)) list.push({ shown, real });
  }
  return list;
}

// Resolves once the mounted folders that exist have been looked through, and
// new files in them are being reported.
export function startWatcher(): Promise<void> {
  if (watcher) return ready;
  const mounts = resolveMounts();
  if (mounts.length === 0) {
    console.log('[watcher] No mounted paths — skipping file watcher');
    return ready;
  }

  console.log(`[watcher] Watching: ${mounts.map(m => m.shown).join(', ')}`);

  // The mounted folder holding a path, the innermost one if they are nested.
  // Takes a path put in native form with resolve(), since on Windows chokidar
  // can hand over forward slashes.
  const innermostFirst = [...mounts].sort((a, b) => b.real.length - a.real.length);
  const mountOf = (abs: string) => innermostFirst.find(m => isWithin(m.real, abs));

  // The paths whose removal may be reported: those chokidar found while
  // looking inside a mounted folder (see ignored), and every file reported as
  // added or changed. A removed path can't be looked at, so its removal is
  // reported only if it is in here.
  const known = new Set<string>();

  // Each mounted folder is watched at its real location, and symlinks inside it
  // are not followed. A watched folder can still be swapped for a symlink while
  // the agent runs, and chokidar then looks through it, so anything in a folder
  // that no longer leads inside the mounted folder is ignored too.
  //
  // chokidar passes stats when it has found a path on disk and is about to
  // start tracking it, and none when it is about to report a path as removed.
  // Only the first adds a path to known. chokidar also turns backslashes into
  // slashes before asking, which on macOS and Linux changes the path of a file
  // with a backslash in its name or in a folder's. The changed path never
  // matches the one chokidar reports as removed, so that removal isn't reported.
  const ignored = (p: string, stats?: Stats): boolean => {
    const abs = resolve(p);
    const mount = mountOf(abs);
    // Outside every mounted folder, chokidar only looks in the nearest folder
    // that exists above a mounted folder that doesn't, waiting for it to appear.
    // Nothing outside is reported (see emit).
    if (!mount) return false;
    if (abs !== mount.real) {
      if (IGNORED.some(re => re.test(abs.slice(mount.real.length)))) return true;
      try {
        if (!isWithin(mount.real, realLocation(dirname(abs)))) return true;
      } catch {
        return true;
      }
    }
    if (stats) known.add(abs);
    return false;
  };

  // A folder that doesn't exist makes chokidar report that it is ready before
  // it has finished looking at the others, so those are watched first, and the
  // rest once it is ready.
  const present: string[] = [];
  const missing: string[] = [];
  for (const m of mounts) (existsSync(m.real) ? present : missing).push(m.real);
  const first = present.length > 0 ? present : missing;
  const later = present.length > 0 ? missing : [];

  watcher = chokidar.watch(first, {
    ignored,
    followSymlinks: false,
    persistent: true,
    ignoreInitial: true,
    depth: 4,
    awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 },
  });

  // A file that is added or changed is checked on disk before it is reported:
  // it must be a regular file, never a symlink, and it must really be inside
  // its mounted folder.
  const isFileInside = (abs: string, mount: Mount): boolean => {
    try {
      return lstatSync(abs).isFile() && isWithin(mount.real, realpathSync.native(abs));
    } catch {
      return false;
    }
  };

  const emit = (type: FileEvent['type']) => (p: string) => {
    const abs = resolve(p);
    const mount = mountOf(abs);
    if (!mount) return;
    if (type === 'unlink') {
      if (!known.delete(abs)) return;
    } else {
      if (!isFileInside(abs, mount)) return;
      known.add(abs);
    }
    // Reported under the mounted folder as configured.
    const path = join(mount.shown, abs.slice(mount.real.length));
    const event: FileEvent = { type, path, timestamp: new Date().toISOString() };
    listeners.forEach(fn => fn(event));
  };

  const current = watcher;
  ready = new Promise(res => current.once('ready', () => {
    if (later.length > 0) current.add(later);
    res();
  }));

  watcher
    .on('add', emit('add'))
    .on('change', emit('change'))
    .on('unlink', emit('unlink'))
    .on('unlinkDir', p => known.delete(resolve(p)))
    .on('error', err => console.error('[watcher] Error:', err));

  return ready;
}

export function onFileEvent(callback: EventCallback) {
  listeners.push(callback);
}

export function stopWatcher() {
  watcher?.close();
  watcher = null;
}
