import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CatalogSource } from '../../src/server/catalog/source';
import { MetadataStore } from '../../src/server/metadata/store';
import { flattenCatalog } from '../../src/server/catalog/build';
import { buildCatalog } from '../../src/server/catalog/build';
import { createCatalogHandler } from '../../src/server/catalog/routes';

async function fixture(run: (dir: string, store: MetadataStore) => Promise<void>) { const dir = await mkdtemp(join(tmpdir(), 'catalog-snapshot-')); const store = new MetadataStore(':memory:'); try { await run(dir, store); } finally { store.close(); await rm(dir, { recursive: true, force: true }); } }
test('snapshots share disk scans across origins and reuse serialized responses until invalidation', async () => fixture(async (dir, store) => {
  await writeFile(join(dir, 'a.cbz'), 'comic'); let scans = 0; let enrichments = 0;
  const source = new CatalogSource(dir, tree => { scans++; store.reconcileLocal(tree); });
  const handler = createCatalogHandler(dir, undefined, () => null, tree => { enrichments++; return store.enrich(tree); }, base => source.read(base), () => `${source.version}:${store.revision}`);
  const first = await handler(new Request('http://localhost/contents.json')); const etag = first.headers.get('ETag')!;
  expect((await handler(new Request('http://localhost/contents.json', { headers: { 'If-None-Match': etag } }))).status).toBe(304);
  expect(scans).toBe(1); expect(enrichments).toBe(1);
  const other = await source.read('https://comic.example'); expect(flattenCatalog(other)[0].link).toStartWith('https://comic.example/files/'); expect(scans).toBe(1);
  await writeFile(join(dir, 'b.cbz'), 'new'); source.invalidate();
  const updated = await handler(new Request('http://localhost/contents.json', { headers: { 'If-None-Match': etag } }));
  expect(updated.status).toBe(200); expect(scans).toBe(2); expect(enrichments).toBe(2);
}));
test('external replacement preserves manual metadata; explicit deletion clears it', async () => fixture(async (dir, store) => {
  await mkdir(join(dir, 'Series')); const path = join(dir, 'Series', 'Comic.cbz'); await writeFile(path, 'old');
  let tree = await buildCatalog(dir, 'http://localhost'); store.reconcileLocal(tree); const id = flattenCatalog(tree)[0].id;
  store.update([id], undefined, { title: 'Old wrong title' });
  await writeFile(join(dir, 'replacement'), 'different'); await rename(join(dir, 'replacement'), path);
  tree = await buildCatalog(dir, 'http://localhost'); store.reconcileLocal(tree);
  expect(store.protectedIds().has(id)).toBe(true); expect(flattenCatalog(store.enrich(tree))[0].metadata?.title).toBe('Old wrong title');
  store.update([id], undefined, { title: 'Another title' });
  await rm(join(dir, 'Series'), { recursive: true }); store.removeLocalPath('Series'); expect(store.protectedIds().has(id)).toBe(false);
}));
test('normal app rename transfers metadata and survives inventory reconciliation', async () => fixture(async (dir, store) => {
  await writeFile(join(dir, 'old.cbz'), 'comic'); let tree = await buildCatalog(dir, 'http://localhost'); store.reconcileLocal(tree);
  const id = flattenCatalog(tree)[0].id; store.update([id], undefined, { title: 'Keep this' });
  await rename(join(dir, 'old.cbz'), join(dir, 'new.cbz'));
  tree = await buildCatalog(dir, 'http://localhost'); const newId = flattenCatalog(tree)[0].id;
  store.transfer(id, [newId]); store.reconcileLocal(tree);
  expect(flattenCatalog(store.enrich(tree))[0].metadata?.title).toBe('Keep this');
}));

test('an unchanged rescan preserves snapshot identity and public revision', async () => fixture(async (dir, store) => {
  await writeFile(join(dir, 'same.cbz'), 'comic');
  const source = new CatalogSource(dir, tree => store.reconcileLocal(tree));
  const first = await source.read('http://localhost');
  const version = source.version, revision = store.revision;
  source.invalidate();
  expect(await source.read('http://localhost')).toBe(first);
  expect(source.version).toBe(version); expect(store.revision).toBe(revision);
}));

test('temporary disappearance preserves manual choices and reconciliation before transfer is safe', async () => fixture(async (dir, store) => {
  const path = join(dir, 'old.cbz');
  await writeFile(path, 'comic');
  let tree = await buildCatalog(dir, 'http://localhost'); store.reconcileLocal(tree);
  const oldId = flattenCatalog(tree)[0].id;
  store.update([oldId], undefined, { title: 'Manual title' });
  await rename(path, join(dir, '.offline'));
  store.reconcileLocal(await buildCatalog(dir, 'http://localhost'));
  expect(store.protectedIds().has(oldId)).toBe(true);
  await rename(join(dir, '.offline'), path);
  tree = await buildCatalog(dir, 'http://localhost'); store.reconcileLocal(tree);
  expect(flattenCatalog(store.enrich(tree))[0].metadata?.title).toBe('Manual title');
  await rename(path, join(dir, 'part.cbz'));
  tree = await buildCatalog(dir, 'http://localhost'); store.reconcileLocal(tree);
  const newId = flattenCatalog(tree)[0].id;
  store.transfer(oldId, [newId], true);
  expect(flattenCatalog(store.enrich(tree))[0].metadata?.title).toBe('Manual title');
}));
