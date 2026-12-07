import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { get } from 'node:http';
import { join } from 'node:path';
import { ServedStore, servedCatalog, type ServedFile } from '../../src/server/putio/served-store';
import { createServedHandler } from '../../src/server/putio/served-routes';
import { createCatalogHandler } from '../../src/server/catalog/routes';
import { PutioClient } from '../../src/server/putio/client';
import { createRemoteStreamer } from '../../src/server/putio/stream';

const comic: ServedFile = { id: 42, name: 'Volume 1.cbz', size: 10, folders: [{id: 9, name:'Comics'}, {id:10,name:'Series'}] };
const request = (method: string, ids: unknown) => new Request('http://localhost/api/served', { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' }, body: JSON.stringify({ids}) });

function fixture(run: (store: ServedStore) => Promise<void>) {
  const store = new ServedStore(':memory:');
  return run(store).finally(() => store.close());
}

test('selection persists, is idempotent and merges nested folders into the catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'served-'));
  try {
    const path = join(dir, 'metadata.sqlite');
    let store = new ServedStore(path);
    store.add([comic]); store.add([comic]); store.close();
    store = new ServedStore(path);
    try {
      expect(store.list()).toHaveLength(1);
      expect(store.get(42)?.name).toBe(comic.name);
      await mkdir(join(dir, 'public'));
      const handle = createCatalogHandler(join(dir, 'public'), 'https://comic.example', base => servedCatalog(store.list(), base));
      const catalog = await handle(new Request('http://localhost/contents.json'));
      const root = await catalog.json();
      const remote = root.children[0];
      expect(remote.name).toBe('put.io');
      expect(remote.children[0].children[0].children[0].link).toBe('https://comic.example/remote/42');
      expect(JSON.stringify(root)).not.toContain('api.put.io');
      store.remove([42]);
      const after = await handle(new Request('http://localhost/contents.json', {headers:{'If-None-Match':catalog.headers.get('ETag')!}}));
      expect(after.status).toBe(200);
      expect((await after.json()).children).toEqual([]);
    } finally { store.close(); }
  } finally { await rm(dir, { recursive:true, force:true }); }
});

test('serve API verifies metadata, keeps batches atomic, and removes locally without put.io mutations', async () => fixture(async store => {
  let calls = 0;
  const client = new PutioClient(() => 'private-token', async (url, init) => {
    calls++;
    expect(init?.method ?? 'GET').toBe('GET');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer private-token');
    const path = new URL(url).pathname;
    if (path === '/v2/files/42') return Response.json({file:{id:42,name:'Volume 1.cbz',size:10,parent_id:10,file_type:'ARCHIVE'}});
    if (path === '/v2/files/43') return Response.json({file:{id:43,name:'Video.mp4',size:10,parent_id:10,file_type:'VIDEO'}});
    return Response.json({parent:{id:10,name:'Series'},breadcrumbs:[[0,'Your files'],[9,'Comics']]});
  });
  let notified = 0;
  const handle = createServedHandler(store, client, undefined, () => { expect(store.list().length).toBeGreaterThan(0); notified++; });
  expect((await handle(request('POST', [42,43]))).status).toBe(400);
  expect(notified).toBe(0);
  expect(store.list()).toEqual([]);
  const added = await handle(request('POST', [42,42]));
  expect(added.status).toBe(200);
  expect(notified).toBe(1);
  expect(store.get(42)?.folders).toEqual(comic.folders);
  expect((await handle(request('POST', ['42']))).status).toBe(400);
  const before = calls;
  expect((await handle(request('DELETE', [42]))).status).toBe(200);
  expect(calls).toBe(before);
  expect(notified).toBe(1);
  expect(store.list()).toEqual([]);
  expect((await handle(new Request('http://localhost/api/served',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://other.example'},body:'{"ids":[42]}'}))).status).toBe(403);
}));

test('proxy gates unselected IDs, streams ranges, and never exposes redirects or secrets', async () => fixture(async store => {
  let calls = 0;
  const client = new PutioClient(() => 'oauth-secret', async (url, init) => {
    calls++;
    const target = new URL(url);
    if (target.hostname === 'api.put.io') return Response.json({url:'https://download.put.io/signed?token=download-secret'});
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    expect(new Headers(init?.headers).get('Range')).toBe('bytes=2-5');
    expect(init?.redirect).toBe('manual');
    if (target.hostname === 'download.put.io') return new Response(null, {status:302,headers:{Location:'https://s70-cdn77.put.io/real?token=download-secret'}});
    return new Response('2345',{status:206,headers:{'Content-Length':'4','Content-Range':'bytes 2-5/10','Accept-Ranges':'bytes','Location':'download-secret','Set-Cookie':'oauth-secret','X-Secret':'download-secret'}});
  });
  const proxy = createRemoteStreamer(store,client);
  expect((await proxy.handle(new Request('http://localhost/remote/42'))).status).toBe(404);
  expect(calls).toBe(0);
  store.add([comic]);
  const result = await proxy.handle(new Request('http://localhost/remote/42',{headers:{Range:'bytes=2-5',Authorization:'client-credential',Cookie:'cookie'}}));
  expect(result.status).toBe(206);
  expect(result.headers.get('Content-Range')).toBe('bytes 2-5/10');
  expect(result.headers.get('Access-Control-Allow-Origin')).toBe('*');
  expect(JSON.stringify([...result.headers])).not.toContain('secret');
  expect(result.headers.has('Location')).toBe(false);
  expect(result.headers.has('Set-Cookie')).toBe(false);
  expect(await result.text()).toBe('2345');
  store.remove([42]);
  expect((await proxy.handle(new Request('http://localhost/remote/42'))).status).toBe(404);
}));

test('proxy supports HEAD, suffix ranges, 416 and safe errors', async () => fixture(async store => {
  store.add([comic]);
  const client = new PutioClient(() => 'token', async (url, init) => {
    if (new URL(url).hostname === 'api.put.io') return Response.json({url:'https://download.put.io/secret'});
    if (init?.method === 'HEAD') return new Response(null,{headers:{'Content-Length':'10','Accept-Ranges':'bytes'}});
    if (new Headers(init?.headers).get('Range') === 'bytes=-2') return new Response('89',{status:206,headers:{'Content-Range':'bytes 8-9/10','Content-Length':'2'}});
    return new Response('upstream-secret',{status:416,headers:{'Content-Range':'bytes */10'}});
  });
  const proxy = createRemoteStreamer(store,client);
  const head = await proxy.handle(new Request('http://localhost/remote/42',{method:'HEAD'}));
  expect(head.status).toBe(200); expect(head.headers.get('Content-Length')).toBe('10'); expect(await head.text()).toBe('');
  expect(await (await proxy.handle(new Request('http://localhost/remote/42',{headers:{Range:'bytes=-2'}}))).text()).toBe('89');
  const invalid = await proxy.handle(new Request('http://localhost/remote/42',{headers:{Range:'bytes=20-30'}}));
  expect(invalid.status).toBe(416); expect(invalid.headers.get('Content-Range')).toBe('bytes */10'); expect(await invalid.text()).toBe('');
  expect((await proxy.handle(new Request('http://localhost/remote/42',{headers:{Range:'bytes=1-2,3-4'}}))).status).toBe(400);
  expect((await proxy.handle(new Request('http://localhost/remote/42',{method:'OPTIONS'}))).status).toBe(204);
}));

test('canceling a reader or stopping serving aborts the upstream fetch', async () => fixture(async store => {
  store.add([comic]);
  let signal: AbortSignal | undefined;
  let canceled = false;
  const client = new PutioClient(() => 'token', async (url, init) => {
    if (new URL(url).hostname === 'api.put.io') return Response.json({url:'https://download.put.io/secret'});
    signal = init?.signal as AbortSignal;
    return new Response(new ReadableStream({pull(controller){controller.enqueue(new Uint8Array([1]));},cancel(){canceled=true;}}));
  });
  const proxy = createRemoteStreamer(store,client);
  const response = await proxy.handle(new Request('http://localhost/remote/42'));
  const reader = response.body!.getReader();
  await reader.read(); await reader.cancel();
  expect(signal?.aborted).toBe(true); expect(canceled).toBe(true);
  const second = await proxy.handle(new Request('http://localhost/remote/42'));
  store.remove([42]); proxy.cancel([42]);
  expect(signal?.aborted).toBe(true);
  await second.body?.cancel();
}));

test('invalid download destinations and failed upstream responses never leak their bodies', async () => fixture(async store => {
  store.add([comic]);
  const invalid = createRemoteStreamer(store,new PutioClient(() => 'token', async () => Response.json({url:'https://evil.example/secret'})));
  expect((await invalid.handle(new Request('http://localhost/remote/42'))).status).toBe(502);
  const failed = createRemoteStreamer(store,new PutioClient(() => 'token', async (url) => new URL(url).hostname === 'api.put.io' ? Response.json({url:'https://download.put.io/secret'}) : new Response('secret-download-url',{status:403})));
  const result = await failed.handle(new Request('http://localhost/remote/42'));
  expect(result.status).toBe(502); expect(await result.text()).not.toContain('secret-download-url');
}));

test('disconnecting an HTTP client stops the upstream transfer', async () => fixture(async store => {
  store.add([comic]);
  let didAbort = false;
  const client = new PutioClient(() => 'token', async (url, init) => {
    if (new URL(url).hostname === 'api.put.io') return Response.json({url:'https://download.put.io/secret'});
    const signal = init?.signal as AbortSignal;
    signal.addEventListener('abort', () => { didAbort = true; }, { once: true });
    return new Response(new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 10));
        if (signal.aborted) { didAbort = true; controller.close(); return; }
        controller.enqueue(new Uint8Array(128 * 1024));
      },
    }));
  });
  const proxy = createRemoteStreamer(store, client);
  const server = Bun.serve({ port:0, fetch:request => proxy.handle(request) });
  try {
    await new Promise<void>((resolve, reject) => {
      const request = get(`http://localhost:${server.port}/remote/42`, response => {
        response.once('data', () => { response.destroy(); request.destroy(); resolve(); });
        response.once('error', error => { if (!response.destroyed) reject(error); });
      });
      request.once('error', error => { if (!request.destroyed) reject(error); });
    });
    for (let i=0; i<100 && !didAbort; i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(didAbort).toBe(true);
  } finally { await server.stop(true); }
}));

test('range streams reuse a signed URL, refresh rejected URLs, and invalidate on removal', async () => fixture(async store => {
  store.add([comic]); let urls = 0; let downloads = 0; let expired = false;
  const client = new PutioClient(() => 'secret', async url => {
    if (new URL(url).hostname === 'api.put.io') { urls++; return Response.json({ url: `https://download.put.io/file${urls}` }); }
    downloads++;
    if (expired && new URL(url).pathname === '/file1') return new Response(null, { status: 403 });
    return new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/10', 'Content-Length': '1' } });
  });
  const proxy = createRemoteStreamer(store, client);
  const read = async () => { const r = await proxy.handle(new Request('http://localhost/remote/42', { headers: { Range: 'bytes=0-0' } })); expect(r.status).toBe(206); expect(await r.text()).toBe('x'); };
  await Promise.all([read(), read()]); expect(urls).toBe(1);
  expired = true; await read(); expect(urls).toBe(2); expect(downloads).toBe(4);
  proxy.cancel([42]); await read(); expect(urls).toBe(3);
}));

test('proxy rejects mismatched upstream Content-Range intervals and chunked 206 byte-length mismatches', async () => fixture(async store => {
  store.add([comic]);
  const client = new PutioClient(() => 'secret', async url => {
    if (new URL(url).hostname === 'api.put.io') return Response.json({ url: 'https://download.put.io/file' });
    return new Response('01', { status: 206, headers: { 'Content-Range': 'bytes 0-1/10', 'Content-Length': '2' } });
  });
  const proxy = createRemoteStreamer(store, client);
  expect((await proxy.handle(new Request('http://localhost/remote/42', { headers: { Range: 'bytes=5-6' } }))).status).toBe(502);
  expect((await proxy.handle(new Request('http://localhost/remote/42'))).status).toBe(502);

  const truncated = createRemoteStreamer(store, new PutioClient(() => 'secret', async url => {
    if (new URL(url).hostname === 'api.put.io') return Response.json({ url: 'https://download.put.io/short' });
    return new Response('5', { status: 206, headers: { 'Content-Range': 'bytes 5-6/10' } });
  }));
  const shortRes = await truncated.handle(new Request('http://localhost/remote/42', { headers: { Range: 'bytes=5-6' } }));
  await expect(shortRes.text()).rejects.toThrow();

  const overflow = createRemoteStreamer(store, new PutioClient(() => 'secret', async url => {
    if (new URL(url).hostname === 'api.put.io') return Response.json({ url: 'https://download.put.io/long' });
    return new Response('567', { status: 206, headers: { 'Content-Range': 'bytes 5-6/10' } });
  }));
  const longRes = await overflow.handle(new Request('http://localhost/remote/42', { headers: { Range: 'bytes=5-6' } }));
  await expect(longRes.text()).rejects.toThrow();
}));
