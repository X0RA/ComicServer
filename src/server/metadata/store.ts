import { fileIdentities } from '../catalog/build';
import { publicationFor, type VolumeExtras } from './volumes';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CatalogFolder } from '../../shared/catalog';
import { describeComic } from './inference';
import type { AutoMatch, MetadataOverride, SeriesMetadata } from '../../shared/metadata';

export class MetadataStore {
  private db: Database;
  revision = 0;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS metadata_missing (id TEXT PRIMARY KEY, since INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS series_access (id INTEGER PRIMARY KEY, accessed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS local_inventory (id TEXT PRIMARY KEY, path TEXT NOT NULL, signature TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS volume_extras (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS series (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS comic_metadata (id TEXT PRIMARY KEY, series_id INTEGER, overrides TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS metadata_manual (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS metadata_auto (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS metadata_migrations (id INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS metadata_lookups (key TEXT PRIMARY KEY, data TEXT NOT NULL, retry_at INTEGER NOT NULL);`);
    // Existing assignments and edits are user choices; preserve them during migration.
    this.db.transaction(() => {
      if (!this.db.query('SELECT id FROM metadata_migrations WHERE id=1').get()) {
        this.db.exec(`INSERT OR IGNORE INTO metadata_manual SELECT id FROM comic_metadata WHERE id NOT IN (SELECT id FROM metadata_auto);
          INSERT INTO metadata_migrations VALUES (1);`);
      }
    })();
  }
  remove(ids: string[]) {
    if (!ids.length) return;
    this.db.transaction(() => { for (const id of ids) for (const table of ['comic_metadata', 'metadata_auto', 'metadata_manual', 'local_inventory', 'metadata_missing']) this.db.query(`DELETE FROM ${table} WHERE id=?`).run(id); })();
    this.revision++;
  }
  removeLocalPath(path: string) {
    const rows = this.db.query('SELECT id, path FROM local_inventory').all() as { id: string; path: string }[];
    this.remove(rows.filter(row => row.path === path || row.path.startsWith(path + '/')).map(row => row.id));
  }
  reconcileLocal(tree: CatalogFolder) {
    const current = new Map<string, { path: string; signature: string }>();
    const walk = (folder: CatalogFolder) => folder.children.forEach(child => {
      if (child.type === 'folder') walk(child);
      else { const identity = fileIdentities.get(child); if (identity) current.set(child.id, identity); }
    }); walk(tree);
    const previous = new Map((this.db.query('SELECT * FROM local_inventory').all() as { id: string; path: string; signature: string }[]).map(row => [row.id, row]));
    this.db.transaction(() => {
      const known = new Set([...previous.keys(), ...(this.db.query('SELECT id FROM comic_metadata UNION SELECT id FROM metadata_manual UNION SELECT id FROM metadata_auto').all() as { id: string }[]).map(row => row.id)]);
      for (const id of known) {
        if (id.startsWith('putio-')) continue;
        if (!current.has(id)) this.db.query('INSERT OR IGNORE INTO metadata_missing VALUES (?, ?)').run(id, Date.now());
        else {
          this.db.query('DELETE FROM metadata_missing WHERE id=?').run(id);
          if (previous.has(id) && previous.get(id)!.signature !== current.get(id)!.signature) {
            // File stats cannot prove identity. Preserve every user choice; retry only automatic matches.
            this.db.query('DELETE FROM metadata_auto WHERE id=?').run(id);
            this.db.query("DELETE FROM comic_metadata WHERE id=? AND overrides='{}' AND id NOT IN (SELECT id FROM metadata_manual)").run(id);
            this.revision++;
          }
        }
      }
      this.remove((this.db.query('SELECT id FROM metadata_missing WHERE since < ?').all(Date.now() - 30 * 86400_000) as { id: string }[]).map(row => row.id));
      for (const [id, identity] of current) if (previous.get(id)?.signature !== identity.signature) {
        this.db.query('INSERT INTO local_inventory VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET path=excluded.path, signature=excluded.signature').run(id, identity.path, identity.signature);
        this.revision++;
      }
    })();
  }
  extras(id: number): VolumeExtras | null {
    const row = this.db.query('SELECT data FROM volume_extras WHERE id=?').get(id) as { data: string } | null;
    return row ? JSON.parse(row.data) : null;
  }
  saveExtras(id: number, data: VolumeExtras) {
    if (JSON.stringify(this.extras(id)) === JSON.stringify(data)) return;
    if (this.db.query('SELECT id FROM comic_metadata WHERE series_id=? LIMIT 1').get(id)) this.revision++;
    this.db.query('INSERT INTO volume_extras VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id, JSON.stringify(data));
  }
  close() { this.db.close(); }
  series(id: number): SeriesMetadata | null {
    const row = this.db.query('SELECT data FROM series WHERE id=?').get(id) as { data: string } | null;
    return row ? JSON.parse(row.data) : null;
  }
  cache(series: SeriesMetadata) {
    const encoded = JSON.stringify(series);
    if (JSON.stringify(this.series(series.id)) !== encoded && this.db.query('SELECT id FROM comic_metadata WHERE series_id=? LIMIT 1').get(series.id)) this.revision++;
    this.db.query('INSERT INTO series VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(series.id, encoded);
    this.db.query('INSERT INTO series_access VALUES (?, (SELECT MAX(?, COALESCE(MAX(accessed), 0) + 1) FROM series_access)) ON CONFLICT(id) DO UPDATE SET accessed=excluded.accessed').run(series.id, Date.now());
    this.db.exec(`DELETE FROM metadata_lookups WHERE retry_at < ${Date.now() - 30 * 86400_000};
      DELETE FROM series WHERE id NOT IN (SELECT series_id FROM comic_metadata WHERE series_id IS NOT NULL)
      AND id NOT IN (SELECT json_extract(data, '$.seriesId') FROM metadata_lookups WHERE json_extract(data, '$.seriesId') IS NOT NULL)
      AND id NOT IN (SELECT id FROM series_access ORDER BY accessed DESC LIMIT 500);
      DELETE FROM series_access WHERE id NOT IN (SELECT id FROM series);
      DELETE FROM volume_extras WHERE id NOT IN (SELECT id FROM series);`);
  }

  update(ids: string[], seriesId: number | null | undefined, overrides: MetadataOverride, reset = false) {
    this.revision++;
    this.db.transaction(() => {
      for (const id of ids) {
        if (reset && (seriesId === undefined || seriesId === null)) {
          this.db.query('DELETE FROM metadata_manual WHERE id=?').run(id);
          this.db.query('DELETE FROM metadata_auto WHERE id=?').run(id);
          this.db.query('DELETE FROM comic_metadata WHERE id=?').run(id);
          continue;
        }
        if (seriesId !== undefined || (!reset && overrides.title !== undefined)) {
          this.db.query('INSERT OR IGNORE INTO metadata_manual VALUES (?)').run(id);
          this.db.query('DELETE FROM metadata_auto WHERE id=?').run(id);
        }
        const old = this.db.query('SELECT series_id, overrides FROM comic_metadata WHERE id=?').get(id) as { series_id: number | null; overrides: string } | null;
        const merged = reset ? {} : { ...JSON.parse(old?.overrides ?? '{}'), ...overrides };
        for (const key of Object.keys(merged)) if (merged[key] === '') delete merged[key];
        this.db.query(`INSERT INTO comic_metadata VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET series_id=excluded.series_id, overrides=excluded.overrides`)
          .run(id, seriesId === undefined ? old?.series_id ?? null : seriesId, JSON.stringify(merged));
      }
    })();
  }
  protectedIds(): Set<string> {
    return new Set((this.db.query(`SELECT id FROM comic_metadata WHERE series_id IS NOT NULL
      UNION SELECT id FROM metadata_manual`).all() as { id: string }[]).map(row => row.id));
  }
  lookup(key: string): { result: AutoMatch; retryAt: number } | null {
    const row = this.db.query('SELECT data, retry_at FROM metadata_lookups WHERE key=?').get(key) as { data: string; retry_at: number } | null;
    return row ? { result: JSON.parse(row.data), retryAt: row.retry_at } : null;
  }
  saveLookup(key: string, result: AutoMatch, retryAt: number) {
    this.db.query('INSERT INTO metadata_lookups VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET data=excluded.data, retry_at=excluded.retry_at').run(key, JSON.stringify(result), retryAt);
  }
  applyAutomatic(ids: string[], result: AutoMatch) {
    return this.db.transaction(() => {
      let matched = 0;
      for (const id of ids) {
        if (this.db.query('SELECT id FROM comic_metadata WHERE id=? AND series_id IS NOT NULL UNION SELECT id FROM metadata_manual WHERE id=?').get(id, id)) continue;
        const existing = this.db.query('SELECT data FROM metadata_auto WHERE id=?').get(id) as { data: string } | null;
        if (existing?.data === JSON.stringify(result) && result.status !== 'matched') continue;
        this.revision++;
        this.db.query('INSERT INTO metadata_auto VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id, JSON.stringify(result));
        if (result.status === 'matched' && result.seriesId && this.series(result.seriesId)) {
          this.db.query(`INSERT INTO comic_metadata (id, series_id) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET series_id=excluded.series_id`).run(id, result.seriesId);
          matched++;
        }
      }
      return matched;
    })();
  }
  transfer(from: string, destinations: string[], split = false) {
    this.revision++;
    this.db.transaction(() => {
      for (const table of ['metadata_manual', 'metadata_auto']) {
        const row = this.db.query(`SELECT * FROM ${table} WHERE id=?`).get(from) as { data?: string } | null;
        if (row) {
          for (const id of destinations) {
            if (table === 'metadata_manual') this.db.query('INSERT OR IGNORE INTO metadata_manual VALUES (?)').run(id);
            else this.db.query('INSERT OR REPLACE INTO metadata_auto VALUES (?, ?)').run(id, row.data!);
          }
          this.db.query(`DELETE FROM ${table} WHERE id=?`).run(from);
        }
      }
      const row = this.db.query('SELECT series_id, overrides FROM comic_metadata WHERE id=?').get(from) as { series_id: number | null; overrides: string } | null;
      if (row) {
        const overrides = JSON.parse(row.overrides);
        if (split) delete overrides.part;
        for (const id of destinations) this.db.query('INSERT INTO comic_metadata VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET series_id=excluded.series_id, overrides=excluded.overrides').run(id, row.series_id, JSON.stringify(overrides));
        this.db.query('DELETE FROM comic_metadata WHERE id=?').run(from);
      }
    })();
  }
  enrich(tree: CatalogFolder): CatalogFolder {
    const ids: string[] = [];
    const collect = (folder: CatalogFolder) => folder.children.forEach(child => child.type === 'folder' ? collect(child) : ids.push(child.id));
    collect(tree);
    const selected = JSON.stringify(ids);
    const rows = this.db.query('SELECT * FROM comic_metadata WHERE id IN (SELECT value FROM json_each(?))').all(selected) as { id: string; series_id: number | null; overrides: string }[];
    const seriesIds = JSON.stringify([...new Set(rows.map(row => row.series_id).filter(id => id !== null))]);
    const extras = new Map((this.db.query('SELECT * FROM volume_extras WHERE id IN (SELECT value FROM json_each(?))').all(seriesIds) as { id: number; data: string }[]).map(row => [row.id, JSON.parse(row.data) as VolumeExtras]));
    const automatic = new Map((this.db.query('SELECT * FROM metadata_auto WHERE id IN (SELECT value FROM json_each(?))').all(selected) as { id: string; data: string }[]).map(row => [row.id, JSON.parse(row.data) as AutoMatch]));
    const assignments = new Map(rows.map(row => [row.id, row]));
    const series = new Map((this.db.query('SELECT * FROM series WHERE id IN (SELECT value FROM json_each(?))').all(seriesIds) as { id: number; data: string }[]).map(row => [row.id, JSON.parse(row.data) as SeriesMetadata]));
    const visit = (folder: CatalogFolder): CatalogFolder => ({ ...folder, children: folder.children.map(child => {
      if (child.type === 'folder') return visit(child);
      const row = assignments.get(child.id);
      const metadata = describeComic(child.name, ['0', 'putio-root'].includes(folder.id) ? null : folder.name,
        row?.series_id ? series.get(row.series_id) ?? null : null, JSON.parse(row?.overrides ?? '{}'));
      if (metadata.series) metadata.publication = publicationFor(metadata, extras.get(metadata.series.id));
      if (automatic.has(child.id)) metadata.autoMatch = automatic.get(child.id);
      return { ...child, displayName: metadata.displayName, metadata };
    }) });
    return visit(tree);
  }
}
