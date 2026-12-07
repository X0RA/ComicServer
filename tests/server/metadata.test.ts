import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describeComic, inferDetails } from '../../src/server/metadata/inference';
import { MetadataStore } from '../../src/server/metadata/store';
import { AniListClient, normalizeMedia } from '../../src/server/metadata/anilist';
import { createMetadataHandler } from '../../src/server/metadata/routes';
import { flattenCatalog } from '../../src/server/catalog/build';
import type { CatalogFolder } from '../../src/shared/catalog';

const media: any = { id: 34632, idMal: 4632, siteUrl: 'https://anilist.co/manga/34632', title: { english: 'Goodnight Punpun', romaji: 'Oyasumi Punpun', native: 'おやすみプンプン' }, synonyms: [], description: 'A &amp; B<br>Story &quot;one&quot;.', format: 'MANGA', status: 'FINISHED', countryOfOrigin: 'JP', isAdult: false, startDate: { year: 2007, month: 3, day: null }, endDate: { year: 2013, month: null, day: null }, volumes: 13, chapters: 147, genres: ['Drama'], tags: [{ name: 'Coming of Age', rank: 95 }, { name: 'Spoiler', rank: 90, isMediaSpoiler: true }, { name: 'Weak', rank: 30 }], averageScore: 88, meanScore: 88, popularity: 100, coverImage: { large: 'https://example.com/cover.jpg', color: '#fff' }, bannerImage: null, staff: { edges: [{ role: 'Story & Art', node: { name: { full: 'Inio Asano', native: null } } }] } };
const tree: CatalogFolder = { id: '0', name: 'root', type: 'folder', children: [{ id: 'folder', name: 'Punpun (Digital)', type: 'folder', children: [{ id: 'file1', type: 'file', name: 'Messy v02 (2010) - Part 01.cbz', size: 2, extension: 'cbz', link: 'http://localhost/files/comic.cbz' }, { id: 'file2', type: 'file', name: 'Messy v03.cbz', size: 3, extension: 'cbz', link: 'http://localhost/files/other.cbz' }] }] };

test('folder fallback and conservative filename inference keep actual file identity', () => {
  expect(inferDetails('Series v02-04 c10.5-12 (2010) (English) (Digital) - Part 03.cbz')).toEqual({ volume: '02-04', chapter: '10.5-12', year: '2010', language: 'English', edition: 'Digital', part: '03' });
  expect(describeComic('Noisy v01.cbz', 'My Series (Digital)', null).displayName).toBe('My Series — Vol. 01');
  expect(describeComic('Series v01.cbz', null, null).title).toBe('Series');
  expect(inferDetails('20th Century Boys.cbz')).toEqual({});
  const store = new MetadataStore(':memory:');
  try {
    const file = flattenCatalog(store.enrich(tree))[0];
    expect(file.name).toBe('Messy v02 (2010) - Part 01.cbz'); expect(file.link).toBe('http://localhost/files/comic.cbz');
    expect(file.metadata?.title).toBe('Punpun'); expect(file.metadata?.source).toBe('folder');
    expect(flattenCatalog(tree)[0].metadata).toBeUndefined();
  } finally { store.close(); }
});

test('normalization handles partial dates, HTML entities, credits, and spoiler filtering', () => {
  const series = normalizeMedia(media);
  expect(series.description).toBe('A & B\nStory "one".');
  expect(series.startDate).toBe('2007-03'); expect(series.endDate).toBe('2013');
  expect(series.tags).toEqual(['Coming of Age']); expect(series.staff[0].name).toBe('Inio Asano');
});

test('persistent bulk matching and refresh preserve individual overrides; reset restores inference', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'comic-metadata-'));
  const path = join(directory, 'metadata.sqlite');
  let store = new MetadataStore(path);
  try {
    store.cache(normalizeMedia(media)); store.update(['file1', 'file2'], 34632, {});
    store.update(['file1'], undefined, { title: 'My title', volume: '5', tags: ['Favourite'] });
    store.close(); store = new MetadataStore(path);
    store.cache(normalizeMedia({ ...media, title: { ...media.title, english: 'Refreshed title' } }));
    let [one, two] = flattenCatalog(store.enrich(tree));
    expect(one.metadata?.title).toBe('My title'); expect(one.metadata?.volume).toBe('5');
    expect(one.metadata?.tags).toEqual(['Coming of Age', 'Favourite']);
    expect(two.metadata?.title).toBe('Refreshed title'); expect(two.metadata?.volume).toBe('03');
    expect(two.metadata?.series?.volumes).toBe(13);
    store.update(['file1'], null, {}, true);
    one = flattenCatalog(store.enrich(tree))[0];
    expect(one.metadata?.title).toBe('Punpun'); expect(one.metadata?.volume).toBe('02'); expect(one.metadata?.series).toBeNull();
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('AniList cache avoids requests and handles rate limits without changing saved metadata', async () => {
  const store = new MetadataStore(':memory:');
  try {
    let calls = 0;
    const client = new AniListClient(store, (async () => { calls++; return Response.json({ data: { Media: media } }); }) as unknown as typeof fetch);
    expect((await client.lookup('34632'))[0].id).toBe(34632);
    await client.lookup('34632'); expect(calls).toBe(1);
    const limited = new AniListClient(store, (async () => new Response('', { status: 429, headers: { 'Retry-After': '12' } })) as unknown as typeof fetch, { sleep: async () => {} });
    await expect(limited.lookup('Other')).rejects.toThrow('12 seconds');
    await expect(limited.lookup('Other again')).rejects.toThrow('12 seconds');
    expect(store.series(34632)?.title.english).toBe('Goodnight Punpun');
    const search = new AniListClient(store, (async () => Response.json({ data: { Page: { media: [media, { ...media, id: 2 }] } } })) as unknown as typeof fetch);
    expect((await search.lookup('Punpun')).length).toBe(2);
  } finally { store.close(); }
});

test('metadata API validates selections atomically, protects writes, and supports clearing a match', async () => {
  const store = new MetadataStore(':memory:'); store.cache(normalizeMedia(media));
  const handler = createMetadataHandler(store, async () => tree);
  const post = (body: unknown, origin = 'http://localhost') => handler(new Request('http://localhost/api/metadata', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) }));
  try {
    expect((await post({ action: 'save', ids: ['file1'], seriesId: 34632 }, 'https://other.example')).status).toBe(403);
    expect((await post({ action: 'save', ids: ['file1', 'missing'], seriesId: 34632 })).status).toBe(409);
    expect(flattenCatalog(store.enrich(tree))[0].metadata?.series).toBeNull();
    expect((await post({ action: 'save', ids: ['file1'], seriesId: 34632, overrides: { tags: [12] } })).status).toBe(400);
    expect((await post({ action: 'save', ids: ['file1'], seriesId: 34632 })).status).toBe(200);
    const data = await (await handler(new Request('http://localhost/api/metadata'))).json();
    expect(data.files[0].metadata.series.id).toBe(34632);
    expect((await post({ action: 'save', ids: ['file1'], seriesId: null })).status).toBe(200);
    expect(flattenCatalog(store.enrich(tree))[0].metadata?.source).toBe('folder');
  } finally { store.close(); }
});

test('rename and split metadata transfer preserves overrides but allows new part inference', () => {
  const store = new MetadataStore(':memory:');
  try {
    store.cache(normalizeMedia(media)); store.update(['old'], 34632, { title: 'My series', part: '9' });
    store.transfer('old', ['renamed']); store.transfer('renamed', ['file1', 'file2'], true);
    const [one, two] = flattenCatalog(store.enrich(tree));
    expect(one.metadata?.title).toBe('My series'); expect(one.metadata?.part).toBe('01');
    expect(two.metadata?.series?.id).toBe(34632); expect(two.metadata?.part).toBeUndefined();
  } finally { store.close(); }
});

test('reset discards typed overrides and releases manual locks for automatic matching', () => {
  const store = new MetadataStore(':memory:');
  try {
    store.cache(normalizeMedia(media)); store.update(['file1', 'file2'], 34632, { title: 'Custom' });
    store.update(['file1'], undefined, { title: 'Discard this' }, true);
    store.update(['file2'], null, {}, true);
    expect(store.protectedIds().has('file1')).toBe(false);
    expect(store.protectedIds().has('file2')).toBe(false);
    const metadata = flattenCatalog(store.enrich(tree))[0].metadata!;
    expect(metadata.overrides).toEqual({}); expect(metadata.source).toBe('folder');
  } finally { store.close(); }
});
test('AniList normalizes nullable staff and queues requests instead of generating local rate-limit errors', async () => {
  const normalized = normalizeMedia({ ...media, staff: { edges: [{ role: 'Art', node: { name: { full: null, native: null } } }] } });
  expect(normalized.staff).toEqual([]);
  const store = new MetadataStore(':memory:'); let active = 0; let maximum = 0; const waits: number[] = [];
  try {
    const client = new AniListClient(store, (async () => {
      active++; maximum = Math.max(maximum, active);
      await Promise.resolve(); active--; return Response.json({ data: { Page: { media: [media] } } });
    }) as unknown as typeof fetch, { spacingMs: 2000, sleep: async ms => { waits.push(ms); } });
    const results = await Promise.all([client.lookup('one'), client.lookup('two'), client.lookup('three')]);
    expect(results).toHaveLength(3); expect(maximum).toBe(1); expect(waits).toHaveLength(2);
  } finally { store.close(); }
});

test('series eviction keeps recently accessed low IDs and leaves catalog revision unchanged for search-only data', () => {
  const store = new MetadataStore(':memory:');
  try {
    const revision = store.revision;
    for (let id = 1000; id < 1510; id++) store.cache(normalizeMedia({ ...media, id }));
    store.cache(normalizeMedia({ ...media, id: 1 }));
    store.cache(normalizeMedia({ ...media, id: 2 }));
    expect(store.series(1)?.id).toBe(1);
    expect(store.series(1000)).toBeNull();
    expect(store.revision).toBe(revision);
    store.update(['comic'], 1, {});
    expect(store.protectedIds().has('comic')).toBe(true);
  } finally { store.close(); }
});
