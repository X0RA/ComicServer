type RemoteFile = { id: number; name: string; parent_id: number | null; file_type: string; content_type: string; size: number };
type RemoteListing = { files: RemoteFile[]; parent?: RemoteFile | null; breadcrumbs?: [number, string][]; cursor: string | null; total?: number };
type Fetcher = (url: string | URL, init?: RequestInit) => Promise<Response>;

class PutioError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function createPutioHandler(token: () => string | undefined = () => process.env.PUTIO_OAUTH_TOKEN, fetcher: Fetcher = fetch) {
  return async (request: Request): Promise<Response> => {
    const headers = { 'Cache-Control': 'no-store' };
    try {
      if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { ...headers, Allow: 'GET' } });
      const input = new URL(request.url);
      if (input.pathname !== '/api/putio/files') throw new PutioError('Not found', 404);
      const parentId = input.searchParams.get('parent_id') ?? '0';
      if (!/^\d+$/.test(parentId) || !Number.isSafeInteger(Number(parentId))) throw new PutioError('Invalid folder', 400);
      const cursor = input.searchParams.get('cursor');
      if (cursor && cursor.length > 16384) throw new PutioError('Invalid page cursor', 400);
      const accessToken = token()?.trim();
      if (!accessToken) throw new PutioError('put.io is not configured. Set PUTIO_OAUTH_TOKEN on the server.', 503);
      const url = new URL(cursor ? 'https://api.put.io/v2/files/list/continue' : 'https://api.put.io/v2/files/list');
      url.searchParams.set('per_page', '100');
      if (!cursor) {
        url.searchParams.set('parent_id', parentId);
        url.searchParams.set('breadcrumbs', '1');
        url.searchParams.set('sort_by', 'NAME_ASC');
      }
      const response = await fetcher(url, {
        method: cursor ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        body: cursor ? new URLSearchParams({ cursor, per_page: '100' }) : undefined,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(20000)]),
        redirect: 'error',
      });
      if (!response.ok) {
        const errors: Record<number, string> = {
          401: 'put.io rejected the token. Check PUTIO_OAUTH_TOKEN on the server.',
          403: 'You do not have access to this put.io folder.',
          404: 'Folder not found on put.io.',
          429: 'put.io is receiving too many requests. Try again shortly.',
        };
        throw new PutioError(errors[response.status] ?? 'Could not load files from put.io. Try refreshing.', errors[response.status] ? response.status : 502);
      }
      const data = await response.json() as RemoteListing;
      if (!Array.isArray(data.files)) throw new PutioError('Unexpected response from put.io.', 502);
      const entry = (file: RemoteFile) => ({
        id: file.id, name: file.name, parentId: file.parent_id,
        type: file.file_type === 'FOLDER' || file.content_type === 'application/x-directory' ? 'directory' : 'file',
        size: file.size,
      });
      if (!cursor && data.parent && entry(data.parent).type !== 'directory') throw new PutioError('This item is not a folder.', 400);
      return Response.json({
        files: data.files.map(entry),
        parent: data.parent ? entry(data.parent) : null,
        breadcrumbs: (data.breadcrumbs ?? []).map(([id, name]) => ({ id, name })),
        cursor: data.cursor || null,
        total: data.total ?? null,
      }, { headers });
    } catch (error) {
      // Never relay upstream bodies, URLs or headers containing credentials to the browser.
      return Response.json({ error: error instanceof PutioError ? error.message : 'Could not reach put.io. Try again.' }, { status: error instanceof PutioError ? error.status : 502, headers });
    }
  };
}

export const handlePutio = createPutioHandler();
