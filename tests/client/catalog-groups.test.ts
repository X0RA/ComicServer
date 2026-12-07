import { expect, test } from 'bun:test';
import { groupComics } from '../../src/client/catalog-groups';
import type { SeriesMetadata } from '../../src/shared/metadata';
const series = { id: 1, title: { english: 'Goodnight Punpun', romaji: 'Oyasumi Punpun', native: null }, synonyms: [], tags: [] } as unknown as SeriesMetadata;
test('volume ordering stays numeric before split parts, regardless of edition artwork', () => {
  const files = ['10', '2', '1'].flatMap(volume => ['2', '1'].map(part => ({ id: `${volume}-${part}`, type: 'file' as const, name: `v${volume} Part ${part}.cbz`, folder: 'Punpun', source: 'local' as const, size: 1, extension: 'cbz' as const, link: '/', metadata: { volume, part, title: 'Goodnight Punpun', displayName: 'Goodnight Punpun', source: 'anilist' as const, series, tags: [], inferred: { volume, part }, overrides: {} } })));
  expect(groupComics(files)[0].files.map(file => file.id)).toEqual(['1-1', '1-2', '2-1', '2-2', '10-1', '10-2']);
});
