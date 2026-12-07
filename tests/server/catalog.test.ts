import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, symlink, truncate, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCatalog } from '../../src/server/catalog/build';
import { createCatalogHandler } from '../../src/server/catalog/routes';
import { type CatalogFile, type CatalogFolder } from '../../src/shared/catalog';

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'catalog-test-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('preserves the reader schema, natural order, nested/empty folders and escaped URLs', async () => fixture(async root => {
  await mkdir(join(root, 'Series "日本" #1'));
  await mkdir(join(root, 'Empty'));
  for (const name of ['Volume10.cbz', 'Volume2.CBZ']) await writeFile(join(root, 'Series "日本" #1', name), 'comic');
  await writeFile(join(root, 'notes.txt'), 'not a comic');
  await writeFile(join(root, 'contents.json'), '{}');
  const tree = await buildCatalog(root, 'https://comic.example/base/');
  expect(tree.id).toBe('0'); expect(tree.name).toBe('root'); expect(tree.type).toBe('folder');
  expect(tree.children.map(node => node.name)).toEqual(['Empty', 'Series "日本" #1']);
  expect((tree.children[0] as CatalogFolder).children).toEqual([]);
  const series = tree.children[1] as CatalogFolder;
  expect(series.children.map(node => node.name)).toEqual(['Volume2.CBZ', 'Volume10.cbz']);
  const file = series.children[0] as CatalogFile;
  expect(file).toEqual({ id: expect.any(String), name: 'Volume2.CBZ', type: 'file', size: 5, extension: 'cbz', link: 'https://comic.example/base/files/Series%20%22%E6%97%A5%E6%9C%AC%22%20%231/Volume2.CBZ' });
}));

test('hidden work files and symlinks do not leak into the catalog', async () => fixture(async root => {
  await mkdir(join(root, '.split-work'));
  await writeFile(join(root, '.split-work', 'partial.cbz'), 'partial');
  await writeFile(join(root, '.hidden.cbz'), 'hidden');
  await writeFile(join(root, 'real.cbz'), 'real');
  await symlink(join(root, 'real.cbz'), join(root, 'alias.cbz'));
  await symlink(root, join(root, 'loop'));
  const tree = await buildCatalog(root, 'http://localhost:3000');
  expect(tree.children.map(node => node.name)).toEqual(['real.cbz']);
}));

test('IDs are deterministic, path-specific and independent of file contents', async () => fixture(async root => {
  for (const directory of ['A', 'B']) { await mkdir(join(root, directory)); await writeFile(join(root, directory, 'same.cbz'), 'first'); }
  const first = await buildCatalog(root, 'http://localhost:3000');
  await writeFile(join(root, 'A', 'same.cbz'), 'changed');
  const second = await buildCatalog(root, 'https://comic.example');
  const a = (first.children[0] as CatalogFolder).children[0];
  const b = (first.children[1] as CatalogFolder).children[0];
  expect(a.id).not.toBe(b.id);
  expect(a.id).toBe((second.children[0] as CatalogFolder).children[0].id);
}));

test('large CBZ files use metadata without reading their content', async () => fixture(async root => {
  const path = join(root, 'Large.cbz');
  await writeFile(path, ''); await truncate(path, 5 * 1024 ** 3);
  const tree = await buildCatalog(root, 'http://localhost:3000');
  expect((tree.children[0] as CatalogFile).size).toBe(5 * 1024 ** 3);
}));

test('HTTP responses support CORS/HEAD/ETags and immediately reflect disk changes', async () => fixture(async root => {
  const handle = createCatalogHandler(root);
  const url = 'http://localhost:3000/contents.json';
  const first = await handle(new Request(url));
  expect(first.headers.get('Access-Control-Allow-Origin')).toBe('*');
  expect(first.headers.get('Cache-Control')).toBe('no-cache');
  const tag = first.headers.get('ETag')!;
  expect((await handle(new Request(url, { headers: { 'If-None-Match': tag } }))).status).toBe(304);
  await writeFile(join(root, 'Added.cbz'), 'abc');
  const updated = await handle(new Request(url, { headers: { 'If-None-Match': tag } }));
  expect(updated.status).toBe(200);
  expect((await updated.json()).children[0].link).toBe('http://localhost:3000/files/Added.cbz');
  await rename(join(root, 'Added.cbz'), join(root, 'Renamed.cbz'));
  expect((await (await handle(new Request(url))).json()).children[0].name).toBe('Renamed.cbz');
  await rm(join(root, 'Renamed.cbz'));
  expect((await (await handle(new Request(url))).json()).children).toEqual([]);
  expect(await (await handle(new Request(url, {method:'HEAD'}))).text()).toBe('');
  expect((await handle(new Request(url, {method:'OPTIONS'}))).status).toBe(204);
  expect((await handle(new Request(url, {method:'POST'}))).status).toBe(405);
}));

test('public URL override works and scan errors are not cached as empty libraries', async () => fixture(async root => {
  await writeFile(join(root, 'Comic.cbz'), 'abc');
  const handle = createCatalogHandler(root, 'https://comic.xora.space');
  expect((await (await handle(new Request('http://internal:3001/contents.json'))).json()).children[0].link).toBe('https://comic.xora.space/files/Comic.cbz');
  const absent = join(root, 'missing');
  const failure = createCatalogHandler(absent);
  expect((await failure(new Request('http://localhost/contents.json'))).status).toBe(500);
  await mkdir(absent);
  expect((await failure(new Request('http://localhost/contents.json'))).status).toBe(200);
}));
