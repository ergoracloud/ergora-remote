import { readdirSync, readFileSync, lstatSync, realpathSync } from 'fs';
import path, { basename, dirname, join, resolve } from 'path';
import { config } from './config.js';

// True when target is root itself or inside it. Both must be absolute.
// Compares whole path segments, so /a/Code-private is not inside /a/Code, and
// a path on another Windows drive or share is never inside. path.relative
// isn't used because on Windows it always ignores case, and resolved paths are
// compared exactly.
export function isWithin(root: string, target: string, ignoreCase = false, p: typeof path = path): boolean {
  root = p.resolve(root);
  target = p.resolve(target);
  if (ignoreCase) {
    root = root.toLowerCase();
    target = target.toLowerCase();
  }
  return target === root || target.startsWith(root.endsWith(p.sep) ? root : root + p.sep);
}

// macOS and Windows file systems usually ignore case, so a path the model
// types in another case is still let through to be resolved. Resolved paths
// carry the case on disk, and those are compared exactly.
const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32';

// Where each mounted folder really is on disk, keyed by its configured path.
// Resolved once, so a mounted symlink that is re-pointed takes effect when the
// agent restarts.
const mountRealpaths = new Map<string, string>();

// The mounted folders: as configured (made absolute) and with every symlink
// resolved. A folder that can't be resolved, such as one that doesn't exist,
// is left out, so nothing is reachable through it.
function mounts(): { shown: string; real: string }[] {
  const list: { shown: string; real: string }[] = [];
  for (const mp of config.mountedPaths) {
    const shown = resolve(mp);
    let real = mountRealpaths.get(shown);
    if (real === undefined) {
      try { real = realpathSync.native(shown); } catch { continue; }
      mountRealpaths.set(shown, real);
    }
    list.push({ shown, real });
  }
  return list;
}

// Where an absolute path really leads, with every symlink resolved. If it
// can't be resolved (it doesn't exist, or it can't be looked at), the nearest
// ancestor that can is resolved and the rest of the path is put back on the
// end, along with the error, so the caller can still tell whether the path is
// inside a mounted folder.
function realpathNearest(abs: string): { real: string; error?: NodeJS.ErrnoException } {
  const rest: string[] = [];
  let error: NodeJS.ErrnoException | undefined;
  let current = abs;
  for (;;) {
    try {
      return { real: join(realpathSync.native(current), ...rest), error };
    } catch (err) {
      const parent = dirname(current);
      if (parent === current) throw err;
      error ??= err as NodeJS.ErrnoException;
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

// An fs error, reported against the path as requested. The error's own message
// names the resolved path, which can show where a symlinked folder really is.
function accessError(shown: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new Error(`Not found: ${shown}`);
  return new Error(`Cannot access ${shown} (${code ?? (err as Error).message})`);
}

// Security: ensure path is within a mounted folder once every symlink in it is
// resolved. Returns the resolved path, which is the one to open. A path that
// doesn't fully resolve is never returned, so a dangling symlink can't be
// followed later.
function assertMounted(targetPath: string): string {
  if (typeof targetPath !== 'string' || targetPath === '') throw new Error('A path is required');
  const abs = resolve(targetPath);
  const denied = () => new Error(`Access denied: ${abs} is not within a mounted path. Mounted: ${config.mountedPaths.join(', ')}`);
  const list = mounts();
  // Nothing outside the mounted folders is looked up on disk, since even a
  // lookup can reach out: on Windows, resolving \\host\share connects to host.
  if (!list.some(m => isWithin(m.shown, abs, FOLD_CASE) || isWithin(m.real, abs, FOLD_CASE))) throw denied();
  let target: ReturnType<typeof realpathNearest>;
  try { target = realpathNearest(abs); } catch { throw denied(); }
  if (!list.some(m => isWithin(m.real, target.real))) throw denied();
  if (target.error) throw accessError(abs, target.error);
  return target.real;
}

export interface FoundFile {
  path: string;
  name: string;
  size: number;
  modified: string;
  relativePath: string;
}

export function findFiles(query: string, basePath?: string): FoundFile[] {
  // Each root is walked at its real location and its results are reported
  // under the path it was given by, so relativePath never has to be worked out
  // by matching a result against the roots.
  const roots = basePath ? [{ real: assertMounted(basePath), shown: resolve(basePath) }] : mounts();
  const results: FoundFile[] = [];
  const queryLower = query.toLowerCase();

  // lstat, and symlinks are skipped: following one could lead out of the
  // mounted folder, or round in a loop.
  function walk(root: { shown: string; real: string }, rel: string, depth = 0) {
    if (depth > 6) return;
    let entries: string[];
    try { entries = readdirSync(join(root.real, rel)); } catch { return; }
    for (const entry of entries) {
      if (entry.startsWith('.') || entry === 'node_modules') continue;
      const relPath = join(rel, entry);
      let stat;
      try { stat = lstatSync(join(root.real, relPath)); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(root, relPath, depth + 1);
      } else if (entry.toLowerCase().includes(queryLower)) {
        results.push({
          path: join(root.shown, relPath),
          name: entry,
          size: stat.size,
          modified: stat.mtime.toISOString(),
          relativePath: relPath,
        });
      }
    }
  }

  for (const root of roots) walk(root, '');
  return results.slice(0, 20);
}

export function listFolder(folderPath: string): { name: string; type: 'file' | 'dir' | 'link'; size: number; modified: string }[] {
  const abs = assertMounted(folderPath);
  const shown = resolve(folderPath);
  let names: string[];
  try {
    names = readdirSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') throw new Error(`Not a folder: ${shown}`);
    throw accessError(shown, err);
  }
  return names
    .filter(n => !n.startsWith('.'))
    .flatMap(name => {
      // lstat: a symlink is listed as a link, never as whatever it points to,
      // which may be outside the mounted folder.
      let stat;
      try { stat = lstatSync(join(abs, name)); } catch { return []; }
      const type = stat.isSymbolicLink() ? 'link' as const : stat.isDirectory() ? 'dir' as const : 'file' as const;
      return [{ name, type, size: stat.size, modified: stat.mtime.toISOString() }];
    })
    .slice(0, 50);
}

export function readFile(filePath: string, maxBytes = 50_000): string {
  const abs = assertMounted(filePath);
  const shown = resolve(filePath);
  // abs is fully resolved, so lstat sees the file itself. Anything else, such
  // as a folder or a named pipe that would block the agent, is refused.
  let stat;
  try { stat = lstatSync(abs); } catch (err) { throw accessError(shown, err); }
  if (!stat.isFile()) throw new Error(`Not a file: ${shown}`);
  if (stat.size > 10_000_000) throw new Error('File too large (>10MB) to read directly');
  let buf: Buffer;
  try { buf = readFileSync(abs); } catch (err) { throw accessError(shown, err); }
  const text = buf.toString('utf8', 0, Math.min(buf.length, maxBytes));
  return text + (buf.length > maxBytes ? `\n\n[...truncated at ${maxBytes} bytes of ${buf.length}]` : '');
}

export function getMountedPaths(): string[] {
  return config.mountedPaths;
}

// Anthropic tool definitions for the agent
export const LOCAL_TOOLS = [
  {
    name: 'find_files',
    description: 'Search for files by name across mounted local folders. Symlinks are not followed.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Filename pattern or substring to search for' },
        base_path: { type: 'string', description: 'Optional: limit search to this subfolder (must be within mounted paths)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_folder',
    description: 'List contents of a local folder. Symlinks are listed with type "link".',
    input_schema: {
      type: 'object' as const,
      properties: {
        folder_path: { type: 'string', description: 'Absolute path to folder (must be within mounted paths)' },
      },
      required: ['folder_path'],
    },
  },
  {
    name: 'read_file',
    description: 'Read the contents of a local file (text files only, max 50KB returned). A symlink is only followed if it leads inside a mounted path.',
    input_schema: {
      type: 'object' as const,
      properties: {
        file_path: { type: 'string', description: 'Absolute path to file (must be within mounted paths)' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'get_mounted_paths',
    description: 'Get the list of local folder paths this agent has access to.',
    input_schema: { type: 'object' as const, properties: {}, required: [] },
  },
] as const;

export function executeTool(name: string, input: Record<string, unknown>): unknown {
  switch (name) {
    case 'find_files':
      return findFiles(input.query as string, input.base_path as string | undefined);
    case 'list_folder':
      return listFolder(input.folder_path as string);
    case 'read_file':
      return readFile(input.file_path as string);
    case 'get_mounted_paths':
      return getMountedPaths();
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
