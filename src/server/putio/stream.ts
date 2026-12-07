import { catalogCors } from '../http/cors';
import { PutioClient, RemoteError } from './client';
import type { ServedStore } from './served-store';

// Redirect targets must remain on put.io's download infrastructure.
function downloadUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !(url.hostname === 'put.io' || url.hostname.endsWith('.put.io'))) throw new RemoteError('Invalid download location from put.io.');
  return url;
}
const cors = { ...catalogCors, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function rangeMatches(requested: string | null, start: bigint, end: bigint, total: bigint): boolean {
  if (!requested || start > end || end >= total) return false;
  const suffix = /^bytes=-(\d+)$/.exec(requested);
  if (suffix) {
    const count = BigInt(suffix[1]);
    return count > 0n && start === (total > count ? total - count : 0n) && end === total - 1n;
  }
  const explicit = /^bytes=(\d+)-(\d*)$/.exec(requested);
  if (!explicit) return false;
  const reqStart = BigInt(explicit[1]);
  const reqEnd = explicit[2] === '' ? total - 1n : (BigInt(explicit[2]) < total - 1n ? BigInt(explicit[2]) : total - 1n);
  return start === reqStart && end === reqEnd;
}

export function createRemoteStreamer(store: ServedStore, client = new PutioClient()) {
  const active = new Map<number, Set<AbortController>>();
  const urls = new Map<number, { url: URL; expires: number }>();
  type UrlJob = { promise: Promise<URL>; abort: AbortController; users: number; done: boolean };
  const jobs = new Map<number, UrlJob>();
  async function signedUrl(id: number, signal: AbortSignal): Promise<URL> {
    signal.throwIfAborted();
    const cached = urls.get(id);
    if (cached && cached.expires > Date.now()) return cached.url;
    let job = jobs.get(id);
    if (!job) {
      const abort = new AbortController();
      const current: UrlJob = { abort, users: 0, done: false, promise: Promise.resolve(new URL('https://put.io')) };
      current.promise = client.get<{ url: string }>(`/files/${id}/url`, abort.signal).then(result => {
        const url = downloadUrl(result.url);
        if (!abort.signal.aborted && store.get(id)) {
          if (urls.size >= 256) urls.delete(urls.keys().next().value!);
          urls.set(id, { url, expires: Date.now() + 120_000 });
        }
        return url;
      }).finally(() => { current.done = true; if (jobs.get(id) === current) jobs.delete(id); });
      job = current; jobs.set(id, job);
    }
    job.users++;
    let listener: () => void = () => {};
    try {
      return await Promise.race([job.promise, new Promise<never>((_, reject) => {
        listener = () => reject(new Error('Canceled')); signal.addEventListener('abort', listener, { once: true });
        if (signal.aborted) listener();
      })]);
    } finally {
      signal.removeEventListener('abort', listener); job.users--;
      if (!job.users && !job.done) { job.abort.abort(); if (jobs.get(id) === job) jobs.delete(id); }
    }
  }
  const cancel = (ids: number[]) => {
    for (const id of ids) { urls.delete(id); jobs.get(id)?.abort.abort(); jobs.delete(id); for (const abort of active.get(id) ?? []) abort.abort(); }
  };
  async function handle(request: Request): Promise<Response> {
    const match = /^\/remote\/(\d+)$/.exec(new URL(request.url).pathname);
    const id = match ? Number(match[1]) : NaN;
    const selected = Number.isSafeInteger(id) ? store.get(id) : null;
    if (!selected) return new Response('File is not served', { status: 404, headers: cors });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405, headers: { ...cors, Allow: 'GET, HEAD, OPTIONS' } });
    const range = request.headers.get('Range');
    if (range && (range.length > 100 || !/^bytes=(?:\d+-\d*|-\d+)$/.test(range))) return new Response('Use a single byte range', { status: 400, headers: cors });
    const abort = new AbortController();
    const disconnect = () => abort.abort();
    request.signal.addEventListener('abort', disconnect, { once: true });
    if (request.signal.aborted) abort.abort();
    const controllers = active.get(id) ?? new Set<AbortController>();
    controllers.add(abort); active.set(id, controllers);
    const cleanup = () => {
      request.signal.removeEventListener('abort', disconnect);
      abort.signal.removeEventListener('abort', cleanup);
      controllers.delete(abort);
      if (!controllers.size && active.get(id) === controllers) active.delete(id);
    };
    abort.signal.addEventListener('abort', cleanup, { once: true });
    if (abort.signal.aborted) cleanup();
    let upstream: Response | undefined;
    try {
      let url = await signedUrl(id, abort.signal);
      const headers = new Headers({ 'Accept-Encoding': 'identity' });
      if (range && request.method === 'GET') headers.set('Range', range);
      // Only the API call receives the OAuth token. Download requests use the signed URL.
      for (let attempt = 0; attempt < 2; attempt++) {
      for (let redirects = 0; ; redirects++) {
        const timer = setTimeout(() => abort.abort(), 20000);
        try { upstream = await client.fetcher(url, { method: request.method, headers, redirect: 'manual', signal: abort.signal }); }
        finally { clearTimeout(timer); }
        if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
        const location = upstream.headers.get('Location');
        await upstream.body?.cancel();
        if (!location || redirects >= 5) throw new RemoteError('put.io download redirect failed.');
        url = downloadUrl(new URL(location, url).href);
      }
      if (attempt === 0 && [401, 403, 404].includes(upstream!.status)) {
        await upstream!.body?.cancel(); urls.delete(id); url = await signedUrl(id, abort.signal); continue;
      }
      break;
      }
      if (!upstream) throw new RemoteError('Empty response from put.io');
      if (!store.get(id) || abort.signal.aborted) throw new RemoteError('File is no longer served.', 404);
      if (upstream.status === 416) {
        const contentRange = upstream.headers.get('Content-Range');
        await upstream.body?.cancel(); cleanup();
        return new Response(null, { status: 416, headers: { ...cors, ...(contentRange && /^bytes \*\/\d+$/.test(contentRange) ? { 'Content-Range': contentRange } : {}) } });
      }
      if (![200, 206].includes(upstream.status)) throw new RemoteError(upstream.status === 404 ? 'File no longer exists on put.io.' : 'put.io could not stream this file.', upstream.status === 404 ? 404 : 502);
      if (upstream.headers.get('Content-Encoding') && upstream.headers.get('Content-Encoding') !== 'identity') throw new RemoteError('Unexpected encoding from put.io.');
      const responseHeaders = new Headers({ ...cors, 'Content-Type': 'application/vnd.comicbook+zip', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(selected.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}` });
      const length = upstream.headers.get('Content-Length');
      if (length && /^\d+$/.test(length)) responseHeaders.set('Content-Length', length);
      const contentRange = upstream.headers.get('Content-Range');
      let expectedBytes: bigint | null = null;
      if (upstream.status === 206) {
        const parsed = contentRange ? /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange) : null;
        if (!parsed) throw new RemoteError('Invalid byte range from put.io.');
        const start = BigInt(parsed[1]), end = BigInt(parsed[2]), total = BigInt(parsed[3]);
        if (request.method !== 'GET' || !rangeMatches(range, start, end, total)) throw new RemoteError('Invalid byte range from put.io.');
        expectedBytes = end - start + 1n;
        if (length && /^\d+$/.test(length) && BigInt(length) !== expectedBytes) throw new RemoteError('Invalid byte range from put.io.');
        responseHeaders.set('Content-Range', contentRange!);
      }
      if (upstream.headers.get('Accept-Ranges') === 'bytes' || upstream.status === 206) responseHeaders.set('Accept-Ranges', 'bytes');
      if (request.method === 'HEAD') {
        await upstream.body?.cancel(); cleanup();
        return new Response(null, { status: upstream.status, headers: responseHeaders });
      }
      if (!upstream.body) throw new RemoteError('Empty stream from put.io.');
      const reader = upstream.body.getReader();
      let sentBytes = 0n;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const timer = setTimeout(() => abort.abort(), 60000);
          try {
            if (abort.signal.aborted) throw new Error('Canceled');
            const { done, value } = await reader.read();
            if (done) {
              if (expectedBytes !== null && sentBytes !== expectedBytes) throw new Error('Remote stream truncated');
              cleanup(); reader.releaseLock(); controller.close();
            } else {
              sentBytes += BigInt(value.byteLength);
              if (expectedBytes !== null && sentBytes > expectedBytes) throw new Error('Remote stream size mismatch');
              controller.enqueue(value);
            }
          } catch {
            abort.abort(); cleanup();
            await reader.cancel().catch(() => {});
            controller.error(new Error('Remote stream interrupted'));
          } finally { clearTimeout(timer); }
        },
        async cancel() { abort.abort(); cleanup(); await reader.cancel().catch(() => {}); },
      }, { highWaterMark: 0 });
      return new Response(stream, { status: upstream.status, headers: responseHeaders });
    } catch (error) {
      abort.abort(); cleanup(); await upstream?.body?.cancel().catch(() => {});
      return new Response(error instanceof RemoteError ? error.message : 'Could not stream file from put.io.', { status: error instanceof RemoteError ? error.status : 502, headers: cors });
    }
  }
  return { handle, cancel };
}
