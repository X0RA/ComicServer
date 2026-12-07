import { test, expect } from 'bun:test';
import { allowedCover, createCoverHandler } from '../../src/server/metadata/covers';
const url = 'https://uploads.mangadex.org/covers/4301d363-ee02-43f4-ae24-4cbf29a74830/example.jpg.256.jpg';
const request = () => new Request(`http://localhost/api/covers?url=${encodeURIComponent(url)}`);
test('image proxy restricts destinations, credentials, queries, and non-image paths', () => {
  expect(allowedCover(url)).toBe(true);
  for (const bad of ['http://localhost/image.jpg', 'https://uploads.mangadex.org.evil.com/covers/a/b.jpg', 'https://user:password@uploads.mangadex.org/covers/a/b.jpg', `${url}?redirect=http://localhost`, 'https://covers.openlibrary.org/search.json']) expect(allowedCover(bad)).toBe(false);
});
test('cover requests coalesce and cache image bytes without forwarding browser credentials', async () => {
  let calls = 0;
  const handle = createCoverHandler((async (_url: string | URL | Request, init?: RequestInit) => { calls++; expect(new Headers(init?.headers).has('cookie')).toBe(false); expect(init?.redirect).toBe('manual'); return new Response('image', { headers: { 'Content-Type': 'image/jpeg' } }); }) as unknown as typeof fetch);
  const results = await Promise.all([handle(request()), handle(request())]);
  expect(await results[0].text()).toBe('image'); expect(results[1].status).toBe(200);
  await handle(request()); expect(calls).toBe(1);
});
test('Open Library cover redirects to archive.org succeed while disallowed redirect targets fail', async () => {
  const ol = 'https://covers.openlibrary.org/b/id/12345-M.jpg';
  const ok = createCoverHandler((async (target: string | URL | Request) => {
    const href = String(target);
    if (href === ol) return new Response(null, { status: 302, headers: { Location: 'https://ia800100.us.archive.org/book/cover.jpg' } });
    return new Response('ol-image', { headers: { 'Content-Type': 'image/jpeg' } });
  }) as unknown as typeof fetch, 0);
  const good = await ok(new Request(`http://localhost/api/covers?url=${encodeURIComponent(ol)}`));
  expect(good.status).toBe(200);
  expect(await good.text()).toBe('ol-image');

  const bad = createCoverHandler((async () => new Response(null, { status: 302, headers: { Location: 'http://localhost/secret.jpg' } })) as unknown as typeof fetch, 0);
  expect((await bad(new Request(`http://localhost/api/covers?url=${encodeURIComponent(ol)}`))).status).toBe(502);
});
test('temporary image failures are not permanently cached and HTML is never returned as an image', async () => {
  let calls = 0;
  const handle = createCoverHandler((async () => ++calls === 1 ? new Response('<html>failure</html>') : new Response('image', { headers: { 'Content-Type': 'image/png' } })) as unknown as typeof fetch, 0);
  expect((await handle(request())).status).toBe(502); expect((await handle(request())).status).toBe(200);
  expect(calls).toBe(2);
});
