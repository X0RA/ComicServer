import { flattenCatalog } from '../catalog/build';
import { sameOrigin, readJson, RequestError } from '../http/request-policy';
import type { AutoMetadata } from './automatic';
import type { CatalogFolder } from '../../shared/catalog';
import { AniListClient, LookupError } from './anilist';
import { MetadataStore } from './store';
import type { MetadataOverride } from '../../shared/metadata';

export function createMetadataHandler(store: MetadataStore, catalog: () => Promise<CatalogFolder>, client = new AniListClient(store), automatic?: AutoMetadata, revision: () => string = () => String(store.revision)) {
  return async (request: Request) => {
    const headers = { 'Cache-Control': 'no-store' };
    const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
    const url = new URL(request.url);
    try {
      if (!sameOrigin(request)) return json({ error: 'Forbidden' }, 403);
      if (request.method === 'GET') {
        if (url.searchParams.has('status')) return json({ automatic: automatic?.status ?? null, revision: revision() });
        return json({ files: flattenCatalog(store.enrich(await catalog())), automatic: automatic?.status ?? null, revision: revision() });
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      if (!request.headers.get('content-type')?.startsWith('application/json')) return json({ error: 'Expected JSON' }, 415);
      const body = await readJson(request);
      if (!body || typeof body !== 'object') return json({ error: 'Invalid request' }, 400);
      if (body.action === 'auto') {
        if (!automatic) return json({ error: 'Automatic tagging is unavailable' }, 503);
        void automatic.start(true);
        return json({ automatic: automatic.status }, 202);
      }
      if (body.action === 'search') {
        if (typeof body.query !== 'string' || !body.query.trim() || body.query.length > 200) return json({ error: 'Enter a title or AniList ID' }, 400);
        return json({ results: await client.lookup(body.query.trim(), body.refresh === true) });
      }
      if (body.action !== 'save' || !Array.isArray(body.ids) || !body.ids.length || body.ids.length > 1000 || body.ids.some((id: unknown) => typeof id !== 'string')) return json({ error: 'Select up to 1,000 comics' }, 400);
      const available = new Set(flattenCatalog(await catalog()).map(file => file.id));
      if (body.ids.some((id: string) => !available.has(id))) return json({ error: 'A selected comic is no longer available. Refresh the list.' }, 409);
      if (body.seriesId !== undefined && body.seriesId !== null && (!Number.isSafeInteger(body.seriesId) || !store.series(body.seriesId))) return json({ error: 'Choose an AniList search result first' }, 400);
      const overrides: MetadataOverride = {};
      if (body.overrides !== undefined && (!body.overrides || typeof body.overrides !== 'object' || Array.isArray(body.overrides))) return json({ error: 'Invalid metadata' }, 400);
      for (const [key, value] of Object.entries(body.overrides ?? {})) {
        if (key === 'tags') {
          if (!Array.isArray(value) || value.length > 50 || value.some(tag => typeof tag !== 'string' || tag.length > 100)) return json({ error: 'Invalid tags' }, 400);
          overrides.tags = [...new Set(value.map(tag => tag.trim()).filter(Boolean))];
        } else if (['title', 'volume', 'chapter', 'part', 'year', 'language', 'edition'].includes(key)) {
          if (typeof value !== 'string' || value.length > 500) return json({ error: `Invalid ${key}` }, 400);
          overrides[key as Exclude<keyof MetadataOverride, 'tags'>] = value.trim();
        } else return json({ error: 'Unknown metadata field' }, 400);
      }
      store.update(body.ids, body.seriesId, overrides, body.reset === true);
      automatic?.notifyChange();
      return json({ ok: true });
    } catch (error) {
      return json({ error: error instanceof LookupError || error instanceof RequestError ? error.message : 'Could not update metadata' }, error instanceof LookupError || error instanceof RequestError ? error.status : 500);
    }
  };
}
