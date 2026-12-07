import { expect, test } from 'bun:test';
import { publicationFor, volumeNumber } from '../../src/server/metadata/volumes';
import { editionVolume, validEdition } from '../../src/server/metadata/enrichment';
import { describeComic } from '../../src/server/metadata/inference';
import { type SeriesMetadata } from '../../src/shared/metadata';
import { type VolumeExtras } from '../../src/server/metadata/volumes';
const series = { id: 1, title: { english: 'Goodnight Punpun', romaji: 'Oyasumi Punpun', native: null }, synonyms: [], tags: [] } as unknown as SeriesMetadata;
const extras: VolumeExtras = { covers: [
  { volume: '1', language: 'en', source: 'mangadex', url: 'english1' },
  { volume: '1', language: 'ja', source: 'mangadex', url: 'japanese1' },
], editions: [], fetchedAt: '', retryAt: 0 };
test('English covers preferred and parts share their parent volume without renumbering', () => {
  const meta = describeComic('Punpun v01 Part 03.cbz', null, series);
  const publication = publicationFor(meta, extras);
  expect(publication.cover?.url).toBe('english1'); expect(publication.number).toBe('1'); expect(publication.part).toBe('03');
  expect(meta.volume).toBe('01'); expect(volumeNumber('1-3')).toBeNull();
});
test('different release numbering does not silently map English omnibuses onto original volumes', () => {
  const data = { ...extras, covers: [...extras.covers, { volume: '2', language: 'ja', source: 'mangadex' as const, url: 'japanese2' }] };
  expect(publicationFor(describeComic('Punpun v1.cbz', null, series), data).cover?.url).toBe('japanese1');
  expect(publicationFor(describeComic('Punpun v1 (Omnibus).cbz', null, series), data).cover?.url).toBe('english1');
  expect(publicationFor(describeComic('Punpun v1 (French).cbz', null, series), data).cover).toBeNull();
});
test('edition verification requires English, matching title and volume', () => {
  const book = { title: 'Goodnight Punpun, Vol. 1', languages: [{ key: '/languages/eng' }] };
  expect(editionVolume(book.title)).toBe('1');
  expect(validEdition(book, series, '1')).toBe(true);
  expect(validEdition(book, series, '2')).toBe(false);
  expect(validEdition({ ...book, title: 'Goodnight Punpun Calendar 1' }, series, '1')).toBe(false);
  expect(validEdition({ ...book, languages: [{ key: '/languages/jpn' }] }, series, '1')).toBe(false);
});

test('provider enrichment is cached per series and shared by split parts in the live catalog', async () => {
  const { MetadataStore } = await import('../../src/server/metadata/store');
  const { VolumeEnricher } = await import('../../src/server/metadata/enrichment');
  const store = new MetadataStore(':memory:');
  const matched = { ...series, staff: [{ name: 'Inio Asano', native: '浅野いにお', role: 'Story & Art' }] };
  store.cache(matched); store.update(['1', '2'], 1, {});
  const tree = { id: '0', name: 'root', type: 'folder' as const, children: ['1', '2'].map(id => ({ id, type: 'file' as const, name: `Goodnight Punpun v01 Part ${id}.cbz`, size: 1, extension: 'cbz' as const, link: '/' })) };
  const calls: string[] = [];
  const fetcher = (async (url: string) => {
    calls.push(url);
    if (url.includes('/manga?')) return Response.json({ data: [{ id: 'manga-id', attributes: { title: { en: 'Goodnight Punpun' }, altTitles: [], links: { al: '1' } } }] });
    if (url.includes('/cover?')) return Response.json({ total: 1, data: [{ attributes: { volume: '1', locale: 'en', fileName: 'cover.jpg' } }] });
    if (url.includes('/search.json')) return Response.json({ docs: [{ title: 'Goodnight Punpun 1', author_name: ['浅野いにお'], edition_key: ['OL123M'] }] });
    return Response.json({ title: 'Goodnight Punpun 1', languages: [{ key: '/languages/eng' }], isbn_13: ['9781421586205'], publishers: ['Viz'], number_of_pages: 426 });
  }) as typeof fetch;
  try {
    const worker = new VolumeEnricher(store, async () => tree, fetcher);
    await worker.run(); await worker.run();
    expect(calls.length).toBe(4);
    const files = store.enrich(tree).children as import('../../src/shared/catalog').CatalogFile[];
    expect(files[0].metadata?.publication?.edition?.isbn).toEqual(['9781421586205']);
    expect(files[0].metadata?.publication?.cover).toEqual(files[1].metadata?.publication?.cover);
    expect(files[1].metadata?.publication?.part).toBe('2');
  } finally { store.close(); }
});

test('explicit language choices override heuristics and accept names and ISO codes regardless of case', () => {
  const data = { ...extras, covers: [...extras.covers, { volume: '2', language: 'ja', source: 'mangadex' as const, url: 'japanese2' }] };
  for (const language of ['English', 'english', 'en', 'ENG']) expect(publicationFor(describeComic('Punpun v1.cbz', null, series, { language }), data).cover?.url).toBe('english1');
  for (const language of ['Japanese', 'japanese', 'ja', 'jpn']) expect(publicationFor(describeComic('Punpun v1.cbz', null, series, { language }), data).cover?.url).toBe('japanese1');
});

test('a failing Open Library edition lookup preserves previously matched editions and follows edition redirects', async () => {
  const { MetadataStore } = await import('../../src/server/metadata/store');
  const { VolumeEnricher } = await import('../../src/server/metadata/enrichment');
  const store = new MetadataStore(':memory:');
  const matched = { ...series, staff: [{ name: 'Inio Asano', native: '浅野いにお', role: 'Story & Art' }] };
  store.cache(matched); store.update(['1', '2'], 1, {});
  store.saveExtras(1, { covers: [], editions: [{ source: 'openlibrary', url: 'https://openlibrary.org/books/OL2M', title: 'Goodnight Punpun 2', volume: '2', language: 'eng', isbn: ['9780000000002'], publishers: ['Viz'], published: null, pages: null, cover: null }], fetchedAt: '', retryAt: 0 });
  const tree = { id: '0', name: 'root', type: 'folder' as const, children: [
    { id: '1', type: 'file' as const, name: 'Goodnight Punpun v01.cbz', size: 1, extension: 'cbz' as const, link: '/' },
    { id: '2', type: 'file' as const, name: 'Goodnight Punpun v02.cbz', size: 1, extension: 'cbz' as const, link: '/' },
  ] };
  const fetcher = (async (url: string) => {
    if (url.includes('/manga?')) return Response.json({ data: [] });
    if (url.includes('/search.json')) return Response.json({ docs: [
      { title: 'Goodnight Punpun 1', author_name: ['Inio Asano'], edition_key: ['OL0M', 'OL1M'] },
      { title: 'Goodnight Punpun 2', author_name: ['Inio Asano'], edition_key: ['OL2M'] },
    ] });
    if (url.endsWith('/OL0M.json')) return Response.json(null);
    if (url.endsWith('/OL1M.json')) return new Response(null, { status: 301, headers: { Location: '/books/OL10M.json' } });
    if (url.endsWith('/OL10M.json')) return Response.json({ title: 'Goodnight Punpun 1', languages: [{ key: '/languages/eng' }], isbn_13: ['9781421586205'], covers: [99] });
    return new Response('error', { status: 503 });
  }) as typeof fetch;
  try {
    const worker = new VolumeEnricher(store, async () => tree, fetcher);
    await worker.run();
    const saved = store.extras(1);
    expect(saved?.editions).toHaveLength(2);
    expect(saved?.editions.find(e => e.volume === '1')?.cover).toBe('https://covers.openlibrary.org/b/id/99-M.jpg');
    expect(saved?.editions.find(e => e.volume === '2')?.isbn).toEqual(['9780000000002']);
    expect(saved?.error).toContain('Open Library');
  } finally { store.close(); }
});
