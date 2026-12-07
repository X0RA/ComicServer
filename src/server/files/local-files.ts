import { lstat, realpath, readdir, rm, link, copyFile, constants } from 'node:fs/promises';
import { resolve, relative, sep, join } from 'node:path';
const reservations = new Map<string, symbol>();
const overlaps = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
export function assertAvailable(paths: string[], owner?: symbol) {
  for (const path of paths) for (const [active, token] of reservations)
    if (token !== owner && overlaps(path, active)) throw new Error('A file in this location is being processed');
}
export function reservePaths(paths: string[], owner = Symbol()) {
  assertAvailable(paths, owner);
  const acquired = paths.filter(path => !reservations.has(path));
  for (const path of acquired) reservations.set(path, owner);
  return { owner, release() { for (const path of acquired) if (reservations.get(path) === owner) reservations.delete(path); } };
}
export const publishing = new Set<string>();
const isHiddenPath = (path: string) => (sep === '/' ? path.split('/') : path.split(/[\\/]/)).some(segment => segment.startsWith('.'));
export async function publicPath(root: string, path: string) {
  if (path.includes('\0') || isHiddenPath(path)) throw new Error('Invalid path');
  const base = await realpath(root); const target = resolve(base, path);
  if (target !== base && !target.startsWith(base + sep)) throw new Error('Invalid path');
  let current = base;
  for (const segment of relative(base, target).split(sep).filter(Boolean)) {
    current = join(current, segment);
    if ((await lstat(current)).isSymbolicLink() || publishing.has(current)) throw new Error('Invalid path');
  }
  return target;
}
export async function publishFile(source: string, destination: string, operations = { link, copyFile }, owner?: symbol) {
  const reservation = reservePaths([destination], owner);
  if (publishing.has(destination)) { reservation.release(); throw new Error('Destination is being published'); }
  publishing.add(destination);
  try {
    try { await operations.link(source, destination); }
    catch (error) {
      if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await operations.copyFile(source, destination, constants.COPYFILE_EXCL);
    }
  } finally { publishing.delete(destination); reservation.release(); }
}
// Only sweep download and split staging names, never user dotfiles or recent work.
export async function sweepStaging(root: string, now = Date.now()) {
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => { console.warn('Skipping an unavailable folder during staging cleanup.'); return []; })) {
    try {
    if (entry.isSymbolicLink()) continue;
    const path = join(root, entry.name);
    if ([...reservations.keys(), ...publishing].some(active => overlaps(path, active))) continue;
    if (/^\.(?:download-[0-9a-f-]{36}|split-[A-Za-z0-9]{6})$/.test(entry.name)) {
      if (now - (await lstat(path)).mtimeMs > 86400_000) await rm(path, { recursive: true, force: true });
    } else if (entry.isDirectory() && !entry.name.startsWith('.')) await sweepStaging(path, now);
    } catch { console.warn('Could not clean a staging entry; will retry later.'); }
  }
}
export function localFileHeaders(name: string) {
  return { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'" };
}
