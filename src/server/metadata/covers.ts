// A bounded, coalescing image cache. Only known metadata image hosts and paths are fetched.
export function allowedCover(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return false;
    if (url.hostname === 'uploads.mangadex.org') return /^\/covers\/[\da-f-]+\/[\w.-]+\.(jpg|png|webp)(?:\.\d+\.jpg)?$/.test(url.pathname);
    if (url.hostname === 'covers.openlibrary.org') return /^\/b\/id\/\d+-[SML]\.jpg$/.test(url.pathname);
    return /^s\d+\.anilist\.co$/.test(url.hostname) && url.pathname.startsWith('/file/anilistcdn/media/manga/') && /\.(jpg|jpeg|png|webp)$/.test(url.pathname);
  } catch { return false; }
}
function allowedRedirect(original: string, target: string): boolean {
  if (allowedCover(target)) return true;
  try {
    const from = new URL(original), to = new URL(target);
    if (to.protocol !== 'https:' || to.username || to.password || to.port) return false;
    if (from.hostname === 'covers.openlibrary.org') return to.hostname === 'archive.org' || to.hostname.endsWith('.archive.org');
    return false;
  } catch { return false; }
}
export function createCoverHandler(fetcher: typeof fetch = fetch, retryMs = 5000) {
  type Image = { bytes: Uint8Array<ArrayBuffer>; type: string; expires: number };
  const cache = new Map<string, Image>(); const pending = new Map<string, Promise<Image>>();
  let bytes = 0;
  const failures = new Map<string, number>();
  async function load(url: string): Promise<Image> {
    const cached = cache.get(url);
    if (cached && cached.expires > Date.now()) return cached;
    if (cached) { cache.delete(url); bytes -= cached.bytes.length; }
    let current = url, response: Response | undefined;
    for (let redirects = 0; ; redirects++) {
      response = await fetcher(current, { signal: AbortSignal.timeout(15_000), redirect: 'manual', headers: { Accept: 'image/jpeg,image/png,image/webp' } });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('Location');
      await response.body?.cancel();
      if (!location || redirects >= 3) throw new Error('Cover unavailable');
      const next = new URL(location, current).href;
      if (!allowedRedirect(url, next)) throw new Error('Cover unavailable');
      current = next;
    }
    const type = response.headers.get('Content-Type')?.split(';')[0] ?? '';
    if (!response.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(type) || !response.body) { await response.body?.cancel(); throw new Error('Cover unavailable'); }
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
    try {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        length += part.value.length;
        if (length > 4 * 1024 ** 2) throw new Error('Cover too large');
        chunks.push(part.value);
      }
    } finally { await reader.cancel(); }
    if (!length) throw new Error('Empty cover');
    const data = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
    while (bytes + length > 32 * 1024 ** 2 || cache.size >= 256) {
      const key = cache.keys().next().value!; bytes -= cache.get(key)!.bytes.length; cache.delete(key);
    }
    const image = { bytes: data, type, expires: Date.now() + 86400_000 };
    cache.set(url, image); bytes += length; return image;
  }
  return async (request: Request) => {
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
    const url = new URL(request.url).searchParams.get('url') ?? '';
    if (!allowedCover(url)) return new Response('Invalid cover', { status: 400 });
    if ((failures.get(url) ?? 0) > Date.now()) return new Response('Cover unavailable', { status: 502, headers: { 'Cache-Control': 'no-store' } });
    failures.delete(url);
    if (!pending.has(url) && pending.size >= 16) return new Response('Cover service busy', { status: 503 });
    try {
      let job = pending.get(url);
      if (!job) { job = load(url); pending.set(url, job); }
      const image = await job;
      return new Response(image.bytes, { headers: { 'Content-Type': image.type, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
    } catch {
      if (failures.size >= 256) failures.delete(failures.keys().next().value!);
      failures.set(url, Date.now() + retryMs);
      return new Response('Cover unavailable', { status: 502, headers: { 'Cache-Control': 'no-store' } }); }
    finally { pending.delete(url); }
  };
}
