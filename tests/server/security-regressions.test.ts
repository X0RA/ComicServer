import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { publicPath, publishFile, sweepStaging, localFileHeaders } from '../../src/server/files/local-files';
import { publicAddress, resolveDownload, openDownload } from '../../src/server/files/download-fetch';
import { sameOrigin, trustedHost, readJson } from '../../src/server/http/request-policy';

async function fixture(run: (root: string) => Promise<void>) { const root = await mkdtemp(join(tmpdir(), 'server-security-')); try { await run(root); } finally { await rm(root, { recursive: true, force: true }); } }
test('file reads reject symlinks in every path component, traversal, and staging files', async () => fixture(async root => {
  const pub = join(root, 'public'); await mkdir(pub); await mkdir(join(root, 'outside')); await writeFile(join(root, 'outside', 'secret'), 'private');
  await symlink(join(root, 'outside'), join(pub, 'alias')); await symlink(join(root, 'outside', 'secret'), join(pub, 'file'));
  await writeFile(join(pub, '.download-temp'), 'partial'); await writeFile(join(pub, 'safe.cbz'), 'safe');
  for (const path of ['alias', 'alias/secret', 'file', '../outside/secret', '.download-temp']) await expect(publicPath(pub, path)).rejects.toThrow();
  expect(await publicPath(pub, 'safe.cbz')).toBe(join(pub, 'safe.cbz'));
}));
test('untrusted local files are attachments and cannot execute scripts on the app origin', () => {
  const headers = localFileHeaders('malicious.html');
  expect(headers['Content-Disposition']).toStartWith('attachment;'); expect(headers['X-Content-Type-Options']).toBe('nosniff'); expect(headers['Content-Security-Policy']).toContain('sandbox');
});
test('startup sweeps only old owned staging names and leaves recent/user files intact', async () => fixture(async root => {
  const old = join(root, '.download-11111111-1111-1111-1111-111111111111');
  const recent = join(root, '.split-ABC123'); const user = join(root, '.notes');
  await writeFile(old, 'stale'); await writeFile(recent, 'active'); await writeFile(user, 'mine');
  await utimes(old, new Date(0), new Date(0)); await sweepStaging(root);
  expect(await Bun.file(old).exists()).toBe(false); expect(await Bun.file(recent).exists()).toBe(true); expect(await Bun.file(user).exists()).toBe(true);
}));
test('exclusive publication falls back on filesystems without hard links without overwriting', async () => fixture(async root => {
  const { copyFile } = await import('node:fs/promises');
  const source = join(root, 'source'); const dest = join(root, 'target'); await writeFile(source, 'new');
  const operations = { link: async () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); }, copyFile };
  await publishFile(source, dest, operations); expect(await readFile(dest, 'utf8')).toBe('new');
  await writeFile(source, 'other'); await expect(publishFile(source, dest, operations)).rejects.toThrow(); expect(await readFile(dest, 'utf8')).toBe('new');
}));
test('download destinations block private, reserved, and mapped addresses and mixed DNS answers', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '172.16.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '100.64.0.1', '224.1.2.3']) expect(publicAddress(address)).toBe(false);
  expect(publicAddress('93.184.216.34')).toBe(true);
  await expect(resolveDownload(new URL('https://example.com'), (async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]) as any)).rejects.toThrow();
});
test('host validation rejects rebinding and explicitly configured HTTPS origins work behind a proxy', () => {
  expect(trustedHost(new Request('http://rebound.evil/api/manage'), new Set(['localhost']))).toBe(false);
  expect(sameOrigin(new Request('http://comic.example/api/manage', { headers: { Origin: 'https://comic.example' } }), 'https://comic.example')).toBe(true);
  expect(sameOrigin(new Request('http://localhost/api/manage', { headers: { Origin: 'https://evil.example' } }), 'https://comic.example')).toBe(false);
});
test('JSON byte limit stops streaming uploads before buffering the full body', async () => {
  let canceled = false;
  const request = new Request('http://localhost', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024)); }, cancel() { canceled = true; } }) });
  await expect(readJson(request, 1500)).rejects.toThrow('Request too large'); expect(canceled).toBe(true);
});

test('downloads outlive header timeout while flowing; stalls and private redirect targets fail', async () => {
  let connections = 0;
  const server = createServer((request, response) => {
    connections++;
    if (request.url === '/redirect') { response.writeHead(302, { Location: 'http://127.0.0.1/private' }); response.end(); return; }
    response.writeHead(200); response.flushHeaders();
    if (request.url === '/stall') { response.write('start'); return; }
    let count = 0; const timer = setInterval(() => { response.write('x'); if (++count === 8) { clearInterval(timer); response.end(); } }, 15);
    response.on('close', () => clearInterval(timer));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const dependencies = {
    resolver: (async (host: string) => [{ address: host === 'example.com' ? '93.184.216.34' : host, family: 4 }]) as any,
    http: ((options: any, callback: any) => { expect(options.hostname).toBe('93.184.216.34'); expect(options.headers.Host).toBe('example.com'); return httpRequest({ ...options, hostname: '127.0.0.1', port }, callback); }) as typeof httpRequest,
    https: httpsRequest,
  };
  const abort = new AbortController();
  try {
    const flowing = await openDownload(new URL('http://example.com/flow'), abort.signal, 80, 90, dependencies);
    expect(await flowing.response.text()).toBe('xxxxxxxx');
    const stalled = await openDownload(new URL('http://example.com/stall'), abort.signal, 80, 50, dependencies);
    await expect(stalled.response.text()).rejects.toThrow();
    await expect(openDownload(new URL('http://example.com/redirect'), abort.signal, 80, 50, dependencies)).rejects.toThrow('private');
    expect(connections).toBe(3);
  } finally { abort.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('a competing publication cannot release the first copy protection', async () => fixture(async root => {
  const { publishing, assertAvailable } = await import('../../src/server/files/local-files');
  const destination = join(root, 'book.cbz');
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const copying = new Promise<void>(resolve => { release = resolve; });
  const operations = {
    link: async () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); },
    copyFile: async () => { entered(); await copying; },
  };
  const first = publishFile('source', destination, operations);
  await ready;
  try {
    await expect(publishFile('other', destination, operations)).rejects.toThrow('being processed');
    expect(publishing.has(destination)).toBe(true);
    expect(() => assertAvailable([root])).toThrow('being processed');
  } finally { release(); await first; }
  expect(publishing.has(destination)).toBe(false);
  expect(() => assertAvailable([destination])).not.toThrow();
}));

test('transaction reservations protect source and all outputs until their owner releases them', async () => fixture(async root => {
  const { reservePaths, assertAvailable } = await import('../../src/server/files/local-files');
  const source = join(root, 'original.cbz'), output = join(root, 'part.cbz');
  await writeFile(source, 'comic');
  const transaction = reservePaths([source, output]);
  try {
    await publishFile(source, output, undefined, transaction.owner);
    expect(() => assertAvailable([source])).toThrow();
    expect(() => assertAvailable([output])).toThrow();
    expect(() => assertAvailable([root])).toThrow();
    await expect(publishFile(source, output)).rejects.toThrow();
  } finally { transaction.release(); }
  expect(() => assertAvailable([source, output])).not.toThrow();
}));
