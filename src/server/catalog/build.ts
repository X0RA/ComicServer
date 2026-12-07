import { publishing } from '../files/local-files';
import type { CatalogFile, CatalogFolder, CatalogNode } from '../../shared/catalog';
import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const fileIdentities = new WeakMap<CatalogFile, { path: string; signature: string }>();

const naturalOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const catalogId = (type: string, path: string) => hash(`${type}:${path}`).slice(0, 32);

// Limit filesystem calls, releasing each slot before recursively visiting children.
function limitIo(concurrency: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(operation: () => Promise<T>): Promise<T> => {
    if (active >= concurrency) await new Promise<void>(resolve => waiting.push(resolve));
    else active++;
    try { return await operation(); }
    finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export async function buildCatalog(root: string, baseUrl: string): Promise<CatalogFolder> {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('PUBLIC_BASE_URL must be an HTTP(S) URL without credentials, query or fragment');
  }
  const prefix = base.href.replace(/\/+$/, '');
  const io = limitIo(16);
  const id = (type: string, segments: string[]) => catalogId(type, segments.join('/'));

  async function visit(segments: string[]): Promise<CatalogFolder | null> {
    const directory = join(root, ...segments);
    let entries;
    try { entries = await io(() => readdir(directory, { withFileTypes: true })); }
    catch (error) { if (segments.length) { console.warn('Skipping an unavailable catalog folder.'); return null; } throw error; }
    entries.sort((a, b) => naturalOrder.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const children = await Promise.all(entries.map(async (entry): Promise<CatalogNode | null> => {
      // Match the old glob's hidden-file behavior and omit temporary download/split data.
      if (entry.name.startsWith('.') || publishing.has(join(directory, entry.name))) return null;
      const childPath = [...segments, entry.name];
      if (entry.isDirectory()) return visit(childPath);
      if (!entry.isFile() || !/\.cbz$/i.test(entry.name)) return null;
      try {
        const info = await io(() => lstat(join(root, ...childPath)));
        if (!info.isFile()) return null; // Never follow symbolic links.
        const file: CatalogFile = {
          id: id('file', childPath), name: entry.name, type: 'file', size: info.size,
          extension: 'cbz', link: `${prefix}/files/${childPath.map(encodeURIComponent).join('/')}`,
        };
        fileIdentities.set(file, { path: childPath.join('/'), signature: `${info.size}:${info.mtimeMs}` });
        return file;
      } catch { console.warn('Skipping an unavailable catalog file.'); return null; }
    }));
    return {
      id: segments.length ? id('folder', segments) : '0',
      name: segments.at(-1) ?? 'root', type: 'folder',
      children: children.filter((child): child is CatalogNode => child !== null),
    };
  }
  return (await visit([]))!;
}


export function flattenCatalog(tree: CatalogFolder, path: string[] = []): (CatalogFile & { folder: string })[] {
  return tree.children.flatMap(child => child.type === 'folder' ? flattenCatalog(child, [...path, child.name]) : [{ ...child, folder: path.join(' / ') }]);
}
