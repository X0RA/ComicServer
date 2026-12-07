import { createHash } from 'node:crypto';
import { buildCatalog } from './build';
import { catalogCors } from '../http/cors';
import type { CatalogFolder } from '../../shared/catalog';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export function createCatalogHandler(root: string, publicBaseUrl?: string, remoteCatalog: (baseUrl: string) => CatalogFolder | null = () => null, enrich: (tree: CatalogFolder) => CatalogFolder = tree => tree, scan: (base: string) => Promise<CatalogFolder> = base => buildCatalog(root, base), revision?: () => string) {
  // Share simultaneous requests, but rescan on subsequent requests to pick up external edits too.
  const pending = new Map<string, Promise<CatalogFolder>>();
  const responses = new Map<string, { tree: CatalogFolder; version: string; body: string; etag: string }>();
  return async (request: Request): Promise<Response> => {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: catalogCors });
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405, headers: { ...catalogCors, Allow: 'GET, HEAD, OPTIONS' } });
    const baseUrl = publicBaseUrl?.trim() || new URL(request.url).origin;
    let snapshot = pending.get(baseUrl);
    if (!snapshot) {
      snapshot = scan(baseUrl);
      pending.set(baseUrl, snapshot);
    }
    try {
      const tree = await snapshot;
      // Read selections after the scan so concurrent removals are reflected immediately.
      const version = revision?.() ?? '';
      let cached = responses.get(baseUrl);
      if (!revision || !cached || cached.tree !== tree || cached.version !== version) {
        const remote = remoteCatalog(baseUrl);
        const body = JSON.stringify(enrich(remote ? { ...tree, children: [...tree.children, remote] } : tree));
        cached = { tree, version, body, etag: `"${hash(body)}"` };
        if (responses.size >= 8) responses.delete(responses.keys().next().value!);
        if (revision) responses.set(baseUrl, cached);
      }
      const { body, etag } = cached;
      const headers = { ...catalogCors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag };
      const tags = request.headers.get('If-None-Match')?.split(',').map(tag => tag.trim().replace(/^W\//, '')) ?? [];
      if (tags.includes(etag) || tags.includes('*')) return new Response(null, { status: 304, headers });
      return new Response(request.method === 'HEAD' ? null : body, { headers });
    } catch {
      return Response.json({ error: 'Could not generate the comic catalog' }, { status: 500, headers: { ...catalogCors, 'Cache-Control': 'no-store' } });
    } finally { if (pending.get(baseUrl) === snapshot) pending.delete(baseUrl); }
  };
}

