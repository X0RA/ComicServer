import { expect, test } from 'bun:test';
import { groupComics, groupVolumeParts } from '../../src/client/catalog-groups';
import type { SeriesMetadata } from '../../src/shared/metadata';
const series = { id: 1, title: { english: 'Goodnight Punpun', romaji: 'Oyasumi Punpun', native: null }, synonyms: [], tags: [] } as unknown as SeriesMetadata;
test('volume ordering stays numeric before split parts, regardless of edition artwork', () => {
  const files = ['10', '2', '1'].flatMap(volume => ['2', '1'].map(part => ({ id: `${volume}-${part}`, type: 'file' as const, name: `v${volume} Part ${part}.cbz`, folder: 'Punpun', source: 'local' as const, size: 1, extension: 'cbz' as const, link: '/', metadata: { volume, part, title: 'Goodnight Punpun', displayName: 'Goodnight Punpun', source: 'anilist' as const, series, tags: [], inferred: { volume, part }, overrides: {} } })));
  expect(groupComics(files)[0].files.map(file => file.id)).toEqual(['1-1', '1-2', '2-1', '2-2', '10-1', '10-2']);
});

test('volume ranges sort by (start, end, part) and group multi-part volumes cleanly', () => {
  const mk = (volume: string, part?: string) => ({
    id: `${volume}${part ? `-${part}` : ''}`,
    type: 'file' as const,
    name: `Homunculus_v${volume}${part ? ` - Part ${part}` : ''}.cbz`,
    folder: 'Homunculus',
    source: 'local' as const,
    size: 10,
    extension: 'cbz' as const,
    link: '/',
    metadata: {
      volume,
      ...(part ? { part } : {}),
      title: 'Homunculus',
      displayName: `Homunculus — Vol. ${volume}${part ? ` — Part ${part}` : ''}`,
      source: 'anilist' as const,
      series: { ...series, id: 2, title: { english: 'Homunculus', romaji: 'Homunculus', native: null } },
      tags: [],
      inferred: { volume, ...(part ? { part } : {}) },
      overrides: {},
    },
  });
  const sorted = groupComics([
    mk('07-08', '01'), mk('05-06', '02'), mk('05'), mk('03-04', '04'), mk('05-06', '01'), mk('07-08', '02'),
  ])[0].files;
  expect(sorted.map(f => f.id)).toEqual(['03-04-04', '05', '05-06-01', '05-06-02', '07-08-01', '07-08-02']);

  const grouped = groupVolumeParts(sorted);
  expect(grouped.map(item => item.kind === 'parts' ? `${item.volume}:${item.files.length}` : `single:${item.file.id}`)).toEqual([
    'single:03-04-04',
    'single:05',
    '05-06:2',
    '07-08:2',
  ]);
});
