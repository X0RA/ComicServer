import { expect, test } from 'bun:test';
import { createPutioHandler } from '../../src/server/putio/browse-routes';

const file = { id: 42, name: 'Comic.cbz', parent_id: 9, file_type: 'ARCHIVE', content_type: 'application/zip', size: 1234 };

test('listing forwards auth only to put.io and returns a minimal browser response', async () => {
  const handler = createPutioHandler(() => 'test-token', async (url, init) => {
    expect(new URL(url).origin).toBe('https://api.put.io');
    expect(new URL(url).searchParams.get('parent_id')).toBe('9');
    expect(new URL(url).searchParams.get('per_page')).toBe('100');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-token');
    return Response.json({ files: [{ ...file, stream_url: 'private-signed-link' }], parent: { ...file, id: 9, name: 'Comics', file_type: 'FOLDER', parent_id: 0 }, breadcrumbs: [[0, 'Your Files'], [9, 'Comics']], total: 101, cursor: 'next-page' });
  });
  const response = await handler(new Request('http://localhost/api/putio/files?parent_id=9'));
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const result = await response.json();
  expect(result.files).toEqual([{ id: 42, name: 'Comic.cbz', parentId: 9, type: 'file', size: 1234 }]);
  expect(result.breadcrumbs[1]).toEqual({id:9,name:'Comics'});
  expect(result.cursor).toBe('next-page');
  expect(JSON.stringify(result)).not.toContain('private-signed-link');
  expect(JSON.stringify(result)).not.toContain('test-token');
});

test('pagination uses form-encoded POST to the continuation endpoint', async () => {
  const handler = createPutioHandler(() => 'test-token', async (url, init) => {
    expect(new URL(url).pathname).toBe('/v2/files/list/continue');
    expect(init?.method).toBe('POST');
    expect((init?.body as URLSearchParams).get('cursor')).toBe('cursor+/=');
    return Response.json({ files: [file], cursor: null });
  });
  const response = await handler(new Request('http://localhost/api/putio/files?parent_id=9&cursor=cursor%2B%2F%3D'));
  expect(response.status).toBe(200);
  expect((await response.json()).cursor).toBe(null);
});

test('missing configuration and invalid IDs fail without contacting put.io', async () => {
  const handler = createPutioHandler(() => '', async () => { throw new Error('Must not be called'); });
  expect((await handler(new Request('http://localhost/api/putio/files'))).status).toBe(503);
  expect((await handler(new Request('http://localhost/api/putio/files?parent_id=../account'))).status).toBe(400);
  expect((await handler(new Request('http://localhost/api/putio/files', {method:'POST'}))).status).toBe(405);
});

test('upstream errors cannot leak tokens and retain useful status codes', async () => {
  for (const status of [401, 403, 404, 429, 500]) {
    const handler = createPutioHandler(() => 'private-token', async () => Response.json({error:'private-token'}, {status}));
    const response = await handler(new Request('http://localhost/api/putio/files'));
    expect(response.status).toBe(status === 500 ? 502 : status);
    expect(await response.text()).not.toContain('private-token');
  }
});
