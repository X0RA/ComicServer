import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CatalogFolder } from '../../shared/catalog';

export type ServedFile = {
  id: number;
  name: string;
  size: number;
  folders: { id: number; name: string }[];
  addedAt?: string;
};
type Row = { id: number; name: string; size: number; folders: string; added_at: string };

export class ServedStore {
  private db: Database;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS served_files (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL,
        folders TEXT NOT NULL, added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );`);
  }
  private decode(row: Row): ServedFile {
    return { id: row.id, name: row.name, size: row.size, folders: JSON.parse(row.folders), addedAt: row.added_at };
  }
  list(): ServedFile[] {
    return this.db.query<Row, []>('SELECT * FROM served_files ORDER BY name, id').all().map(row => this.decode(row));
  }
  get(id: number): ServedFile | null {
    const row = this.db.query<Row, [number]>('SELECT * FROM served_files WHERE id = ?').get(id);
    return row ? this.decode(row) : null;
  }
  add(files: ServedFile[]) {
    const insert = this.db.query('INSERT INTO served_files (id, name, size, folders) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, size=excluded.size, folders=excluded.folders');
    this.db.transaction(() => { for (const file of files) insert.run(file.id, file.name, file.size, JSON.stringify(file.folders)); })();
  }
  remove(ids: number[]) {
    const remove = this.db.query('DELETE FROM served_files WHERE id = ?');
    this.db.transaction(() => { for (const id of ids) remove.run(id); })();
  }
  close() { this.db.close(); }
}

export function servedCatalog(files: ServedFile[], baseUrl: string): CatalogFolder | null {
  if (!files.length) return null;
  const root: CatalogFolder = { id: 'putio-root', name: 'put.io', type: 'folder', children: [] };
  const folders = new Map<string, CatalogFolder>([['putio-root', root]]);
  for (const file of files) {
    let parent = root;
    for (const folder of file.folders) {
      const id = `putio-folder-${folder.id}`;
      let node = folders.get(id);
      if (!node) {
        node = { id, name: folder.name, type: 'folder', children: [] };
        parent.children.push(node); folders.set(id, node);
      }
      parent = node;
    }
    parent.children.push({ id: `putio-file-${file.id}`, name: file.name, type: 'file', size: file.size, extension: 'cbz', link: `${baseUrl.replace(/\/+$/, '')}/remote/${file.id}` });
  }
  function sort(node: CatalogFolder) {
    node.children.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    for (const child of node.children) if (child.type === 'folder') sort(child);
  }
  sort(root);
  return root;
}
