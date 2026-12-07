import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AutoMetadata, matchGroups, rankMatches } from '../../src/server/metadata/automatic';
import { filenameTitle } from '../../src/server/metadata/inference';
import { MetadataStore } from '../../src/server/metadata/store';
import type { SeriesMetadata } from '../../src/shared/metadata';
import type { CatalogFolder, CatalogFile } from '../../src/shared/catalog';
import { flattenCatalog } from '../../src/server/catalog/build';
import { LookupError } from '../../src/server/metadata/anilist';

const series = (id: number, title: string, aliases: string[] = []): SeriesMetadata => ({
  source: 'anilist', id, malId: null, url: `https://anilist.co/manga/${id}`, title: { english: title, romaji: null, native: null }, synonyms: aliases, description: null, format: 'MANGA', status: null, country: null, adult: false, startDate: null, endDate: null, volumes: null, chapters: null, genres: [], tags: [], score: null, meanScore: null, popularity: null, cover: null, coverColor: null, banner: null, staff: [], fetchedAt: new Date().toISOString(),
});
const file = (id: string, name: string): CatalogFile => ({ id, name, type: 'file', size: 1, extension: 'cbz', link: `http://localhost/files/${id}` });
const folder = (name: string, children: CatalogFolder['children']): CatalogFolder => ({ id: name, name, type: 'folder', children });
const root = (children: CatalogFolder['children']): CatalogFolder => ({ id: '0', name: 'root', type: 'folder', children });
const punpun = series(34632, 'Goodnight Punpun', ['Oyasumi Punpun']);

test('derives series before volume and author suffixes, uses folders for generic names, separates mixed folders', () => {
  expect(filenameTitle('Oyasumi Punpun Vol. 02 - Asano Inio - Part 01.cbz')).toBe('Oyasumi Punpun');
  const tree = root([folder('punpun', [file('1', 'Oyasumi Punpun v01.cbz'), file('2', 'Oyasumi Punpun v02 - Part 1.cbz')]), folder('Goodnight Punpun', [file('3', '001.cbz')]), folder('Collection', [file('4', 'Fire Punch v01.cbz'), file('5', 'Chainsaw Man v01.cbz')])]);
  const groups = matchGroups(tree, new Set(['3']));
  expect(groups.map(g => g.queries[0])).toEqual(['Oyasumi Punpun', 'Fire Punch', 'Chainsaw Man']);
  expect(groups[0].ids).toEqual(['1', '2']);
  expect(matchGroups(tree, new Set()).find(g => g.ids.includes('3'))?.queries).toEqual(['Goodnight Punpun']);
});

test('matches aliases and Unicode; rejects ambiguous matches, weak guesses, and sequels', () => {
  expect(rankMatches('Oyasumi Punpun', [punpun]).seriesId).toBe(34632);
  expect(rankMatches('おやすみプンプン', [series(1, 'おやすみプンプン')]).status).toBe('matched');
  expect(rankMatches("Dead Dead Demon’s Dededede Destruction", [series(1, "Dead Dead Demon's Dededede Destruction")]).status).toBe('matched');
  expect(rankMatches('Monster', [series(1, 'Monster'), series(2, 'Monster')]).status).toBe('review');
  expect(rankMatches('Fire Punch', [series(1, 'Fire Punch 2')]).status).toBe('review');
  expect(rankMatches('Unknown', [punpun]).status).toBe('review');
  expect(rankMatches('Unknown', []).status).toBe('no-match');
});

test('background passes coalesce, match series once, and tag new volumes from persistent cache after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auto-metadata-'));
  let store = new MetadataStore(join(directory, 'meta.sqlite'));
  let calls = 0;
  const tree = root([folder('punpun', [file('1', 'Oyasumi Punpun v01.cbz'), file('2', 'Oyasumi Punpun v02.cbz')])]);
  const lookup = async () => { calls++; return [punpun]; };
  try {
    const worker = new AutoMetadata(store, async () => tree, { waitMs: 0, lookup });
    const run = worker.start(); expect(worker.start()).toBe(run); await run;
    expect(calls).toBe(1); expect(worker.status.matched).toBe(2);
    expect(flattenCatalog(store.enrich(tree))[0].metadata?.autoMatch?.status).toBe('matched');
    store.close(); store = new MetadataStore(join(directory, 'meta.sqlite'));
    (tree.children[0] as CatalogFolder).children.push(file('3', 'Oyasumi Punpun v03.cbz'));
    await new AutoMetadata(store, async () => tree, { waitMs: 0, lookup }).start();
    expect(calls).toBe(1); expect(flattenCatalog(store.enrich(tree))[2].metadata?.series?.id).toBe(34632);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('manual correction/removal during lookup wins and removed files are never assigned', async () => {
  const store = new MetadataStore(':memory:');
  const tree = root([file('1', 'Oyasumi Punpun v01.cbz'), file('2', 'Oyasumi Punpun v02.cbz'), file('3', 'Oyasumi Punpun v03.cbz')]);
  try {
    const worker = new AutoMetadata(store, async () => tree, { waitMs: 0, lookup: async () => {
      store.update(['1'], null, {}); store.update(['2'], undefined, { title: 'My choice' }); tree.children.pop(); return [punpun];
    } });
    await worker.start(); expect(worker.status.matched).toBe(0);
    const files = flattenCatalog(store.enrich(tree));
    expect(files[0].metadata?.series).toBeNull(); expect(files[1].metadata?.title).toBe('My choice');
    expect(store.protectedIds().has('3')).toBe(false);
    await worker.start(true); expect(worker.status.total).toBe(0);
  } finally { store.close(); }
});

test('ambiguous results keep fallback, persist review suggestions, and avoid repeated API requests', async () => {
  const store = new MetadataStore(':memory:'); let calls = 0;
  const tree = root([folder('Monster', [file('1', 'Monster v01.cbz')])]);
  try {
    const worker = new AutoMetadata(store, async () => tree, { waitMs: 0, lookup: async () => { calls++; return [series(1, 'Monster'), series(2, 'Monster')]; } });
    await worker.start(); await worker.start(); expect(calls).toBe(1);
    const metadata = flattenCatalog(store.enrich(tree))[0].metadata!;
    expect(metadata.source).toBe('folder'); expect(metadata.series).toBeNull(); expect(metadata.autoMatch?.candidates.length).toBe(2);
    await worker.start(true); expect(calls).toBe(2);
  } finally { store.close(); }
});

test('upstream failures are retried later without a request storm, and rate-limit wait is honored', async () => {
  const store = new MetadataStore(':memory:'); let calls = 0; const waits: number[] = [];
  const tree = root([file('1', 'Oyasumi Punpun v01.cbz')]);
  try {
    const worker = new AutoMetadata(store, async () => tree, { waitMs: 120_000, lookup: async () => { calls++; throw new LookupError('Rate limited', 429); } }, async ms => { waits.push(ms); });
    await worker.start(); await worker.start(); expect(calls).toBe(1); expect(waits).toEqual([120_000]);
    expect(flattenCatalog(store.enrich(tree))[0].metadata?.autoMatch?.status).toBe('error');
    expect(store.lookup('v2:oyasumipunpun')!.retryAt).toBeGreaterThan(Date.now() + 100_000);
  } finally { store.close(); }
});

test('release clutter and verified author suffixes match without trusting arbitrary suffixes', () => {
  expect(filenameTitle('[Group] Solanin_2008_Digital.cbz')).toBe('Solanin');
  expect(filenameTitle('solanin (2008) (Digital) (1r0n).cbz')).toBe('solanin');
  const solanin = { ...series(33731, 'Solanin'), staff: [{ name: 'Inio Asano', native: null, role: 'Story & Art' }] };
  expect(rankMatches('Solanin - Asano Inio', [solanin]).status).toBe('matched');
  expect(rankMatches('Solanin - Another story', [solanin]).status).toBe('review');
  expect(matchGroups(root([file('s', 'Solanin - Asano Inio.cbz')]), new Set())[0].queries).toEqual(['Solanin - Asano Inio', 'Solanin']);
});

test('arrivals during a running lookup queue another pass instead of being lost', async () => {
  const store = new MetadataStore(':memory:');
  const tree = root([file('1', 'Oyasumi Punpun v01.cbz')]);
  let calls = 0;
  try {
    const worker = new AutoMetadata(store, async () => tree, { waitMs: 0, lookup: async () => {
      calls++;
      if (calls === 1) { tree.children.push(file('2', 'Solanin (2008).cbz')); worker.notifyChange(); return [punpun]; }
      return [series(33731, 'Solanin')];
    } });
    await worker.start();
    expect(calls).toBe(2);
    expect(flattenCatalog(store.enrich(tree)).map(f => f.metadata?.series?.id)).toEqual([34632, 33731]);
  } finally { store.close(); }
});

test('file detail edits do not accidentally disable automatic tagging after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auto-edit-'));
  let store = new MetadataStore(join(directory, 'meta.sqlite'));
  try {
    store.update(['1'], undefined, { volume: '2' });
    store.close(); store = new MetadataStore(join(directory, 'meta.sqlite'));
    expect(store.protectedIds().has('1')).toBe(false);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('recursive filesystem events tag a newly published nested file without periodic polling', async () => {
  const { watchCatalogChanges } = await import('../../src/server/catalog/watch');
  const { buildCatalog } = await import('../../src/server/catalog/build');
  const { mkdir, writeFile, rename } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'auto-watch-'));
  const store = new MetadataStore(':memory:');
  let stop = () => {}; let calls = 0;
  try {
    const catalog = () => buildCatalog(directory, 'http://localhost');
    const worker = new AutoMetadata(store, catalog, { waitMs: 0, lookup: async () => { calls++; return [series(33731, 'Solanin')]; } });
    let completed!: () => void;
    const notification = new Promise<void>(resolve => { completed = resolve; });
    stop = watchCatalogChanges(directory, () => { void worker.start().then(completed); }, () => { throw new Error('Watch failed'); }, 30);
    await mkdir(join(directory, 'nested'));
    await writeFile(join(directory, 'nested', '.download-temp'), 'test');
    await rename(join(directory, 'nested', '.download-temp'), join(directory, 'nested', 'solanin (2008) (Digital).cbz'));
    await Promise.race([notification, new Promise((_, reject) => setTimeout(() => reject(new Error('No filesystem event')), 2000))]);
    expect(calls).toBe(1);
    expect(flattenCatalog(store.enrich(await catalog()))[0].metadata?.series?.id).toBe(33731);
  } finally { stop(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('cached unresolved groups reuse one catalog scan and avoid unchanged writes', async () => {
  const store = new MetadataStore(':memory:'); let scans = 0;
  const tree = root(Array.from({ length: 30 }, (_, i) => file(String(i), `Unknown Series ${i} v01.cbz`)));
  try {
    for (const group of matchGroups(tree, new Set())) store.saveLookup(group.key, { status: 'no-match', query: group.queries[0], candidates: [], checkedAt: 'fixed' }, Date.now() + 100_000);
    const worker = new AutoMetadata(store, async () => { scans++; return tree; }, { waitMs: 0, lookup: async () => { throw new Error('Should use cache'); } });
    await worker.start(); const version = store.revision; scans = 0;
    await worker.start(); expect(scans).toBe(1); expect(store.revision).toBe(version);
  } finally { store.close(); }
});

test('forced scans requested during volume enrichment run after the active pass', async () => {
  const store = new MetadataStore(':memory:'); let calls = 0;
  const tree = root([file('1', 'Unknown v1.cbz')]);
  try {
    const worker = new AutoMetadata(store, async () => tree, { waitMs: 0, lookup: async () => { calls++; return []; } });
    let queued = false;
    worker.afterScan = async () => { if (!queued) { queued = true; void worker.start(true); } };
    await worker.start(); expect(calls).toBe(2);
  } finally { store.close(); }
});
