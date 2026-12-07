import type { CatalogFolder } from '../../shared/catalog';
import type { MetadataStore } from './store';
import type { BookEdition, SeriesMetadata, VolumeCover } from '../../shared/metadata';
import type { VolumeExtras } from './volumes';
import { normalizeTitle } from './inference';
import { parseVolumeRange, volumeNumber } from './volumes';

type DexManga = { id: string; attributes: { title: Record<string, string>; altTitles: Record<string, string>[]; links?: Record<string, string> } };
type DexCover = { attributes: { volume: string | null; locale: string; fileName: string } };
type SearchBook = { title: string; author_name?: string[]; edition_key?: string[] };
type Edition = { title: string; subtitle?: string; languages?: { key: string }[]; isbn_13?: string[]; isbn_10?: string[]; publishers?: string[]; publish_date?: string; number_of_pages?: number; covers?: number[] };
export function editionVolume(title: string) {
  const match = /(?:\b(?:vol(?:ume)?\.?|book)\s*|\s)(\d+(?:\s*[-–]\s*\d+)?)(?:\s*\[.*\]|\s*\(.*\))?\s*$/i.exec(title);
  return match ? parseVolumeRange(match[1])?.label ?? null : null;
}
function editionTitle(title: string) {
  return normalizeTitle(title.replace(/\[[^\]]*\]|\([^)]*\)/g, '').replace(/(?:\b(?:vol(?:ume)?\.?|book)\s*|\s)\d+(?:\s*[-–]\s*\d+)?\s*$/i, '').replace(/\b(?:the\s+)?omnibus\b\s*$/i, '').trim());
}
export function validEdition(book: Edition, series: SeriesMetadata, volume: string | null) {
  if (!book || typeof book !== 'object' || typeof book.title !== 'string' || !Array.isArray(book.languages)) return false;
  const aliases = [...Object.values(series.title), ...series.synonyms].filter((value): value is string => !!value).map(normalizeTitle);
  return book.languages.some(language => language?.key === '/languages/eng') && editionVolume(book.title) === volume && aliases.includes(editionTitle(book.title));
}
export class VolumeEnricher {
  private nextRequest = 0;
  private backoff = new Map<string, number>();
  private running: Promise<void> | null = null;
  private rerun = false;
  constructor(private store: MetadataStore, private catalog: () => Promise<CatalogFolder>, private fetcher: typeof fetch = fetch) {}
  private async get<T>(url: string, allowOpenLibraryRedirect = false): Promise<T> {
    const provider = new URL(url).hostname;
    if (Date.now() < (this.backoff.get(provider) ?? 0)) throw new Error('Provider cooldown');
    await new Promise(resolve => setTimeout(resolve, Math.max(0, this.nextRequest - Date.now())));
    this.nextRequest = Date.now() + 1100;
    let current = url, response: Response;
    for (let redirects = 0; ; redirects++) {
      response = await this.fetcher(current, { headers: { Accept: 'application/json', 'User-Agent': 'ComicReaderServer/1.0 (personal comic catalog)' }, signal: AbortSignal.timeout(15_000), redirect: allowOpenLibraryRedirect ? 'manual' : 'error' });
      if (!allowOpenLibraryRedirect || ![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('Location');
      await response.body?.cancel();
      if (!location || redirects >= 3) throw new Error('Metadata provider redirect failed');
      const next = new URL(location, current);
      if (next.protocol !== 'https:' || next.hostname !== 'openlibrary.org') throw new Error('Metadata provider redirect rejected');
      current = next.href;
    }
    if (response.status === 429) {
      const delay = Number(response.headers.get('Retry-After')) || 60;
      this.backoff.set(provider, Date.now() + Math.max(60, delay) * 1000);
    }
    if (!response.ok) throw new Error(`Metadata provider returned ${response.status}`);
    return response.json() as Promise<T>;
  }
  run(): Promise<void> {
    if (this.running) { this.rerun = true; return this.running; }
    this.running = (async () => { do { this.rerun = false; await this.scan(); } while (this.rerun); })().finally(() => { this.running = null; });
    return this.running;
  }
  private async scan() {
    const groups = new Map<number, { series: SeriesMetadata; volumes: Set<string | null> }>();
    const visit = (tree: CatalogFolder) => tree.children.forEach(node => {
      if (node.type === 'folder') return visit(node);
      if (!node.metadata?.series) return;
      const series = node.metadata.series;
      const group = groups.get(series.id) ?? { series, volumes: new Set<string | null>() };
      group.volumes.add(parseVolumeRange(node.metadata.volume)?.label ?? null); groups.set(series.id, group);
    });
    visit(this.store.enrich(await this.catalog()));
    for (const { series, volumes } of groups.values()) {
      const old = this.store.extras(series.id);
      const signature = 'v3:' + [...volumes].sort().join(',');
      if (old && old.retryAt > Date.now() && (old as VolumeExtras & { signature?: string }).signature === signature) continue;
      let covers = old?.covers ?? []; let editions = old?.editions ?? []; let mangaDexUrl = old?.mangaDexUrl;
      const errors: string[] = [];
      try {
        const query = series.title.romaji || series.title.english || series.title.native!;
        const results = await this.get<{ data: DexManga[] }>(`https://api.mangadex.org/manga?title=${encodeURIComponent(query)}&limit=20`);
        const linked = results.data.filter(manga => manga.attributes.links?.al === String(series.id) || (series.malId && manga.attributes.links?.mal === String(series.malId)));
        const aliases = new Set([...Object.values(series.title), ...series.synonyms].filter((value): value is string => !!value).map(normalizeTitle));
        const exact = results.data.filter(manga => [...Object.values(manga.attributes.title), ...manga.attributes.altTitles.flatMap(Object.values)].some(title => aliases.has(normalizeTitle(title))));
        const matches = linked.length ? linked : exact;
        if (matches.length === 1) {
          const id = matches[0].id; const found: VolumeCover[] = [];
          for (let offset = 0; offset < 1000; offset += 100) {
            const page = await this.get<{ data: DexCover[]; total: number }>(`https://api.mangadex.org/cover?manga[]=${id}&limit=100&offset=${offset}`);
            for (const cover of page.data) {
              const volume = volumeNumber(cover.attributes.volume);
              if (volume && /^[\w.-]+$/.test(cover.attributes.fileName)) found.push({ volume, language: cover.attributes.locale, source: 'mangadex', url: `https://uploads.mangadex.org/covers/${id}/${cover.attributes.fileName}.256.jpg` });
            }
            if (offset + page.data.length >= page.total || !page.data.length) break;
          }
          covers = found; mangaDexUrl = `https://mangadex.org/title/${id}`;
        }
      } catch { errors.push('MangaDex lookup unavailable'); }
      try {
        const query = series.title.english || series.title.romaji || series.title.native!;
        const results = await this.get<{ docs: SearchBook[] }>(`https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=40&fields=title,author_name,edition_key`);
        const authors = series.staff.filter(person => typeof person.name === 'string' && /story|art/i.test(person.role)).flatMap(person => [normalizeTitle(person.name.split(/\s+/).sort().join(' ')), ...(person.native ? [normalizeTitle(person.native)] : [])]);
        const fetched = new Set<string>(); const found = new Map<string, BookEdition>();
        let editionFailed = false;
        outer: for (const doc of results.docs) {
          const volume = editionVolume(doc.title);
          if (!volumes.has(volume) || !doc.author_name?.some(name => authors.includes(normalizeTitle(name.split(/\s+/).sort().join(' '))))) continue;
          for (const id of doc.edition_key?.slice(0, 3) ?? []) {
            if (!/^OL\d+M$/.test(id) || fetched.has(id) || fetched.size >= 40) continue;
            fetched.add(id);
            let edition: BookEdition | null = null;
            try {
              const book = await this.get<Edition>(`https://openlibrary.org/books/${id}.json`, true);
              if (!book || typeof book !== 'object' || typeof book.title !== 'string') throw new Error('Malformed edition response');
              if (!validEdition(book, series, volume)) continue;
              const isbn = Array.isArray(book.isbn_13) ? book.isbn_13.filter((v): v is string => typeof v === 'string') : Array.isArray(book.isbn_10) ? book.isbn_10.filter((v): v is string => typeof v === 'string') : [];
              const publishers = Array.isArray(book.publishers) ? book.publishers.filter((v): v is string => typeof v === 'string') : [];
              const coverId = Array.isArray(book.covers) && typeof book.covers[0] === 'number' && book.covers[0] > 0 ? book.covers[0] : null;
              edition = { source: 'openlibrary', url: `https://openlibrary.org/books/${id}`, title: book.title, volume, language: 'eng', isbn, publishers, published: typeof book.publish_date === 'string' ? book.publish_date : null, pages: typeof book.number_of_pages === 'number' ? book.number_of_pages : null, cover: coverId ? `https://covers.openlibrary.org/b/id/${coverId}-M.jpg` : null };
            } catch {
              editionFailed = true;
              if (Date.now() < (this.backoff.get('openlibrary.org') ?? 0)) break outer;
              continue;
            }
            if (edition) { found.set(volume ?? 'standalone', edition); break; }
          }
        }
        if (!editionFailed) {
          editions = [...found.values()];
        } else if (found.size) {
          const merged = new Map(editions.map(edition => [edition.volume ?? 'standalone', edition]));
          for (const [key, edition] of found) merged.set(key, edition);
          editions = [...merged.values()];
        }
        if (editionFailed) errors.push('Open Library lookup unavailable');
      } catch { errors.push('Open Library lookup unavailable'); }
      const data: VolumeExtras & { signature: string } = { covers, editions, mangaDexUrl, signature, fetchedAt: new Date().toISOString(), retryAt: Date.now() + (errors.length ? 15 * 60_000 : 30 * 86400_000), ...(errors.length ? { error: errors.join('; ') } : {}) };
      this.store.saveExtras(series.id, data);
    }
  }
}
