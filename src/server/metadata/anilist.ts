import { decodeHTML } from 'entities';
import type { SeriesMetadata } from '../../shared/metadata';
import type { MetadataStore } from './store';

const fields = `id idMal siteUrl title { romaji english native } synonyms description(asHtml: false)
  format status countryOfOrigin isAdult startDate { year month day } endDate { year month day }
  volumes chapters genres tags { name rank isMediaSpoiler isGeneralSpoiler } averageScore meanScore popularity
  coverImage { extraLarge large color } bannerImage
  staff(perPage: 8, sort: [RELEVANCE]) { edges { role node { name { full native } } } }`;
type Media = {
  id: number; idMal: number | null; siteUrl: string; title: SeriesMetadata['title']; synonyms: string[];
  description: string | null; format: string | null; status: string | null; countryOfOrigin: string | null; isAdult: boolean;
  startDate: { year: number | null; month: number | null; day: number | null } | null;
  endDate: Media['startDate']; volumes: number | null; chapters: number | null; genres: string[];
  tags: { name: string; rank: number; isMediaSpoiler: boolean; isGeneralSpoiler: boolean }[];
  averageScore: number | null; meanScore: number | null; popularity: number | null;
  coverImage: { extraLarge: string | null; large: string | null; color: string | null } | null;
  bannerImage: string | null; staff: { edges: { role: string; node: { name: { full: string | null; native: string | null } } }[] } | null;
};
function date(value: Media['startDate']) {
  if (!value?.year) return null;
  return `${value.year}${value.month ? `-${String(value.month).padStart(2, '0')}${value.day ? `-${String(value.day).padStart(2, '0')}` : ''}` : ''}`;
}
export function normalizeMedia(m: Media): SeriesMetadata {
  return {
    source: 'anilist', id: m.id, malId: m.idMal, url: m.siteUrl, title: m.title, synonyms: m.synonyms ?? [],
    description: m.description ? decodeHTML(m.description.replace(/<br\s*\/?\s*>/gi, '\n').replace(/<[^>]*>/g, '')).replace(/\n{3,}/g, '\n\n').trim() : null,
    format: m.format, status: m.status, country: m.countryOfOrigin, adult: m.isAdult,
    startDate: date(m.startDate), endDate: date(m.endDate), volumes: m.volumes, chapters: m.chapters,
    genres: m.genres ?? [], tags: (m.tags ?? []).filter(t => !t.isMediaSpoiler && !t.isGeneralSpoiler && t.rank >= 60).map(t => t.name),
    score: m.averageScore, meanScore: m.meanScore, popularity: m.popularity,
    cover: m.coverImage?.extraLarge || m.coverImage?.large || null, coverColor: m.coverImage?.color ?? null,
    banner: m.bannerImage, staff: (m.staff?.edges ?? []).filter(e => typeof e.node?.name?.full === 'string' && e.node.name.full.trim()).map(e => ({ name: e.node.name.full!, native: e.node.name.native, role: e.role })),
    fetchedAt: new Date().toISOString(),
  };
}
export class LookupError extends Error { constructor(message: string, public status = 502) { super(message); } }
export class AniListClient {
  private nextRequest = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private searches = new Map<string, { until: number; results: SeriesMetadata[] }>();
  constructor(private store: MetadataStore, private fetcher: typeof fetch = fetch, private options: { spacingMs?: number; sleep?: (ms: number) => Promise<void> } = {}) {}
  get waitMs() { return Math.max(0, this.nextRequest - Date.now()); }
  lookup(query: string, refresh = false): Promise<SeriesMetadata[]> {
    const result = this.queue.then(() => this.lookupQueued(query, refresh));
    this.queue = result.catch(() => {});
    return result;
  }
  private async lookupQueued(query: string, refresh: boolean): Promise<SeriesMetadata[]> {
    const id = /^\d+$/.test(query) ? Number(query) : null;
    if (id && !refresh) { const cached = this.store.series(id); if (cached) return [cached]; }
    const key = query.toLowerCase();
    const cached = this.searches.get(key);
    if (!refresh && cached && cached.until > Date.now()) { cached.results.forEach(item => this.store.cache(item)); return cached.results; }
    if (this.waitMs > 10_000) throw new LookupError(`AniList rate limit reached. Retry in ${Math.ceil(this.waitMs / 1000)} seconds.`, 429);
    if (this.waitMs) await (this.options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms))))(this.waitMs);
    this.nextRequest = Date.now() + (this.options.spacingMs ?? 2100);
    let response: Response;
    try {
      response = await this.fetcher('https://graphql.anilist.co', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: id ? `query ($id: Int) { Media(id: $id, type: MANGA) { ${fields} } }` : `query ($search: String) { Page(perPage: 10) { media(search: $search, type: MANGA) { ${fields} } } }`, variables: id ? { id } : { search: query } }),
        signal: AbortSignal.timeout(20_000), redirect: 'error',
      });
    } catch { throw new LookupError('AniList could not be reached. Your saved metadata is unchanged.'); }
    if (response.status === 429) {
      const retry = response.headers.get('Retry-After');
      const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : 60;
      this.nextRequest = Date.now() + Math.max(1, seconds) * 1000;
      throw new LookupError(`AniList rate limit reached. Retry in ${seconds} seconds.`, 429);
    }
    if (response.status === 404) return [];
    if (!response.ok) throw new LookupError('AniList is unavailable. Your saved metadata is unchanged.');
    const result = await response.json() as { data?: { Media?: Media; Page?: { media: Media[] } }; errors?: unknown[] };
    if (result.errors?.length || !result.data) throw new LookupError('AniList could not complete the lookup.');
    const results = (id ? result.data.Media ? [result.data.Media] : [] : result.data.Page?.media ?? []).map(normalizeMedia);
    results.forEach(item => this.store.cache(item));
    if (this.searches.size >= 100) this.searches.delete(this.searches.keys().next().value!);
    this.searches.set(key, { until: Date.now() + 300_000, results });
    return results;
  }
}
