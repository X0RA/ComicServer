import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { projectRoot, paths, projectPath } from '../../src/server/paths';
import { MetadataStore } from '../../src/server/metadata/store';
import { CatalogSource } from '../../src/server/catalog/source';
import { createFilesHandler } from '../../src/server/files/routes';
import { flattenCatalog } from '../../src/server/catalog/build';

test('project paths stay rooted independently of source directories', () => {
  expect(paths.public).toBe(join(projectRoot, 'public'));
  expect(paths.dist).toBe(join(projectRoot, 'dist'));
  expect(projectPath('.data/served.sqlite')).toBe(join(projectRoot, '.data/served.sqlite'));
  expect(projectPath('/tmp/absolute.sqlite')).toBe('/tmp/absolute.sqlite');
  expect(projectPath(':memory:')).toBe(':memory:');
});

test('extracted file routes preserve management, catalog invalidation, and download errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comic-routes-'));
  const store = new MetadataStore(':memory:');
  const source = new CatalogSource(root, tree => store.reconcileLocal(tree));
  const handler = createFilesHandler(root, source, store, () => source.invalidate(), 1000);
  const manage = (body: object) => handler(new Request('http://localhost/api/manage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  try {
    expect((await manage({ action: 'mkdir', name: 'Series' }))?.status).toBe(200);
    await writeFile(join(root, 'Series', 'old.cbz'), 'comic');
    source.invalidate();
    const tree = await source.read('http://localhost');
    store.update([flattenCatalog(tree)[0].id], undefined, { title: 'Keep metadata' });
    expect((await manage({ action: 'rename', path: 'Series/old.cbz', name: 'new.cbz' }))?.status).toBe(200);
    expect(flattenCatalog(store.enrich(await source.read('http://localhost')))[0].metadata?.title).toBe('Keep metadata');
    const listing = await handler(new Request('http://localhost/api/files/Series'));
    expect(await listing!.json()).toEqual([{ name: 'new.cbz', type: 'file', path: 'Series/new.cbz', size: 5 }]);
    const download = await manage({ action: 'download', path: 'Series', url: 'not a URL' });
    expect(download?.status).toBe(400);
    expect((await download!.json()).error).toBeString();
    const file = await handler(new Request('http://localhost/files/Series/new.cbz'));
    expect(file?.headers.get('Content-Disposition')).toStartWith('attachment;');
    expect(file?.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await file?.text()).toBe('comic');
    const missing = await handler(new Request('http://localhost/files/Series/missing.cbz'));
    expect(missing?.status).toBe(404);
    expect(missing?.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect((await manage({ action: 'delete', path: 'Series' }))?.status).toBe(200);
    expect(flattenCatalog(await source.read('http://localhost'))).toHaveLength(0);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('production entry works from another cwd with SPA routes, files and original database locations', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'comic-startup-'));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await cp(join(projectRoot, 'src/server'), join(fixture, 'src/server'), { recursive: true });
    await cp(join(projectRoot, 'src/shared'), join(fixture, 'src/shared'), { recursive: true });
    await mkdir(join(fixture, 'public'));
    await mkdir(join(fixture, 'dist'));
    await mkdir(join(fixture, 'elsewhere'));
    await symlink(join(projectRoot, 'node_modules'), join(fixture, 'node_modules'));
    await writeFile(join(fixture, 'dist/index.html'), '<html>fixture frontend</html>');
    await mkdir(join(fixture, 'dist/assets'));
    await writeFile(join(fixture, 'dist/assets/app.js'), 'console.log("admin-bundle");');
    await writeFile(join(fixture, 'public/example.txt'), '0123456789');
    const dbPath = join(fixture, '.data/metadata.sqlite');
    const existing = new MetadataStore(dbPath);
    existing.update(['retained'], undefined, { title: 'Existing database' });
    existing.close();
    child = Bun.spawn([process.execPath, resolve(fixture, 'src/server/main.ts')], {
      cwd: join(fixture, 'elsewhere'),
      env: { PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    let output = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const origin = await Promise.race([
      (async () => {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error('Server exited before listening');
          output += new TextDecoder().decode(chunk.value);
          const match = /at (http:\/\/[^\s]+)/.exec(output);
          if (match) return match[1];
        }
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Server startup timed out')), 5000); }),
    ]).finally(() => clearTimeout(timer));
    reader.releaseLock();
    // Unauthenticated: public files and catalog work, admin UI and APIs do not leak.
    const file = await fetch(new URL('/files/example.txt', origin));
    expect(file.status).toBe(200);
    expect(await file.text()).toBe('0123456789');
    const head = await fetch(new URL('/files/example.txt', origin), { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('10');
    expect(head.headers.get('content-type')).toBeTruthy();
    expect(await head.text()).toBe('');
    expect((await fetch(new URL('/contents.json', origin))).status).toBe(200);
    const anonHome = await fetch(new URL('/', origin), { redirect: 'manual' });
    expect(anonHome.status).toBe(302);
    expect(anonHome.headers.get('location')).toBe('/setup');
    const anonAsset = await fetch(new URL('/assets/app.js', origin));
    expect(anonAsset.status).toBe(401);
    expect(await anonAsset.text()).not.toContain('admin-bundle');
    const anonApi = await fetch(new URL('/api/files', origin));
    expect(anonApi.status).toBe(401);
    expect(anonApi.headers.get('x-auth-required')).toBe('1');

    // First-run setup creates the admin account and issues a session cookie.
    const requestOrigin = new URL(origin).origin;
    const setupRes = await fetch(new URL('/setup', origin), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: requestOrigin },
      body: new URLSearchParams({ username: 'admin', password: 'password123', confirm: 'password123' }),
    });
    expect(setupRes.status).toBe(303);
    expect(setupRes.headers.get('location')).toBe('/');
    const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toStartWith('comic_session=');

    // Setup is permanently closed once configured.
    expect((await fetch(new URL('/setup', origin), { method: 'POST', headers: { Origin: requestOrigin } })).status).toBe(404);

    for (const path of ['/', '/browse/punpun', '/put.io/123', '/served', '/metadata', '/catalog', '/catalog/']) {
      const response = await fetch(new URL(path, origin), { headers: { Cookie: cookie } });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('vary')).toContain('Cookie');
      expect(await response.text()).toContain('fixture frontend');
    }
    expect((await fetch(new URL('/assets/app.js', origin), { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await fetch(new URL('/api/files', origin), { headers: { Cookie: cookie } })).status).toBe(200);
    const reopened = new MetadataStore(dbPath);
    try { expect(reopened.protectedIds().has('retained')).toBe(true); } finally { reopened.close(); }
    expect(await Bun.file(join(fixture, '.data/served.sqlite')).exists()).toBe(true);
    expect(await Bun.file(join(fixture, '.data/auth.sqlite')).exists()).toBe(true);
    expect(await Bun.file(join(fixture, 'src/server/.data/metadata.sqlite')).exists()).toBe(false);
  } finally {
    if (child) { child.kill(); await child.exited; }
    await rm(fixture, { recursive: true, force: true });
  }
}, 10000);
