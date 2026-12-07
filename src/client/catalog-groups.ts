import type { CatalogFile } from '../shared/catalog';

export type CatalogComic = CatalogFile & { folder: string; source: 'local' | 'putio' };
export type CatalogSeries = { key: string; title: string; files: CatalogComic[] };
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function groupComics(files: CatalogComic[]): CatalogSeries[] {
  const groups = new Map<string, CatalogSeries>();
  for (const file of files) {
    const series = file.metadata?.series;
    const title = file.metadata?.title || file.folder.split(' / ').at(-1) || file.name;
    // AniList identities span folders and sources; unmatched titles stay scoped to their folder.
    const key = series ? `anilist:${series.id}` : JSON.stringify([file.source, file.folder, title.normalize('NFKC').toLowerCase()]);
    const group = groups.get(key) ?? { key, title, files: [] };
    group.files.push(file);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.files.sort((a, b) => {
      for (const field of ['volume', 'chapter', 'part'] as const) {
        const left = a.metadata?.[field]; const right = b.metadata?.[field];
        if (left && right) { const order = natural.compare(left, right); if (order) return order; }
        else if (left || right) return left ? -1 : 1;
      }
      return natural.compare(a.name, b.name) || a.id.localeCompare(b.id);
    });
  }
  return [...groups.values()].sort((a, b) => natural.compare(a.title, b.title) || a.key.localeCompare(b.key));
}
