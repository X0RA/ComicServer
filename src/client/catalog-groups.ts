import type { CatalogFile } from '../shared/catalog';

export type CatalogComic = CatalogFile & { folder: string; source: 'local' | 'putio' };
export type CatalogSeries = { key: string; title: string; files: CatalogComic[] };
export type CatalogVolumeGroup =
  | { kind: 'single'; file: CatalogComic }
  | { kind: 'parts'; key: string; volume: string; files: CatalogComic[] };

const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function parseRange(value?: string): [number, number] | null {
  if (!value) return null;
  const match = /^\s*(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*$/.exec(value);
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : start;
  return [start, end];
}

function compareField(left?: string, right?: string): number {
  if (left && right) {
    const lr = parseRange(left);
    const rr = parseRange(right);
    if (lr && rr) {
      if (lr[0] !== rr[0]) return lr[0] - rr[0];
      if (lr[1] !== rr[1]) return lr[1] - rr[1];
    }
    const order = natural.compare(left, right);
    if (order) return order;
    return 0;
  }
  if (left || right) return left ? -1 : 1;
  return 0;
}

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
        const order = compareField(a.metadata?.[field], b.metadata?.[field]);
        if (order) return order;
      }
      return natural.compare(a.name, b.name) || a.id.localeCompare(b.id);
    });
  }
  return [...groups.values()].sort((a, b) => natural.compare(a.title, b.title) || a.key.localeCompare(b.key));
}

export function groupVolumeParts(files: CatalogComic[]): CatalogVolumeGroup[] {
  const items: CatalogVolumeGroup[] = [];
  for (let i = 0; i < files.length; ) {
    const first = files[i];
    const volumeKey = first.metadata?.publication?.number ?? first.metadata?.volume ?? null;
    if (volumeKey && first.metadata?.part) {
      let end = i + 1;
      while (end < files.length) {
        const next = files[end];
        const nextKey = next.metadata?.publication?.number ?? next.metadata?.volume ?? null;
        if (nextKey === volumeKey && next.metadata?.part) end++;
        else break;
      }
      if (end - i >= 2) {
        items.push({ kind: 'parts', key: `${volumeKey}:${first.id}`, volume: first.metadata.volume ?? volumeKey, files: files.slice(i, end) });
        i = end;
        continue;
      }
    }
    items.push({ kind: 'single', file: first });
    i++;
  }
  return items;
}
