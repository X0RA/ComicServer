import { sameOrigin, readJson, RequestError } from '../http/request-policy';
import { PutioClient, RemoteError, type RemoteFile } from './client';
import { ServedStore, type ServedFile } from './served-store';

const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

export function createServedHandler(store: ServedStore, client = new PutioClient(), onRemove: (ids: number[]) => void = () => {}, onAdded: () => void = () => {}) {
  return async (request: Request): Promise<Response> => {
    const headers = { 'Cache-Control': 'no-store' };
    try {
      if (request.method === 'GET') return Response.json({ files: store.list() }, { headers });
      if (!['POST', 'DELETE'].includes(request.method)) return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { ...headers, Allow: 'GET, POST, DELETE' } });
      if (!sameOrigin(request) || !request.headers.get('content-type')?.startsWith('application/json')) throw new RemoteError('Forbidden', 403);
      const body = await readJson(request);
      if (!Array.isArray(body?.ids) || !body.ids.length || body.ids.length > 100 || !body.ids.every(validId)) throw new RemoteError('Select between 1 and 100 files.', 400);
      const ids = [...new Set<number>(body.ids)];
      if (request.method === 'DELETE') {
        store.remove(ids); onRemove(ids);
      } else {
        // Trust only metadata fetched from put.io, not client-supplied names, paths or URLs.
        const folderRequests = new Map<number, Promise<ServedFile['folders']>>();
        function folders(parentId: number): Promise<ServedFile['folders']> {
          if (!parentId) return Promise.resolve([]);
          let pending = folderRequests.get(parentId);
          if (!pending) {
            pending = client.get<{ breadcrumbs: [number, string][]; parent: RemoteFile }>(`/files/list?parent_id=${parentId}&per_page=1&breadcrumbs=1`, request.signal).then(data => {
              if (!data.parent || data.parent.id !== parentId || !Array.isArray(data.breadcrumbs)) throw new RemoteError('Could not read the put.io folder path.');
              const path = data.breadcrumbs.filter(([id]) => id !== 0 && id !== parentId).map(([id, name]) => ({ id, name }));
              path.push({ id: parentId, name: data.parent.name });
              if (!path.every(item => validId(item.id) && typeof item.name === 'string') || new Set(path.map(item => item.id)).size !== path.length) throw new RemoteError('Invalid put.io folder path.');
              return path;
            });
            folderRequests.set(parentId, pending);
          }
          return pending;
        }
        const selected: ServedFile[] = [];
        for (let start = 0; start < ids.length; start += 4) {
          selected.push(...await Promise.all(ids.slice(start, start + 4).map(async id => {
            const { file } = await client.get<{ file: RemoteFile }>(`/files/${id}`, request.signal);
            if (!file || file.id !== id || typeof file.name !== 'string' || !/\.cbz$/i.test(file.name) || file.file_type === 'FOLDER' || file.content_type === 'application/x-directory' || !Number.isSafeInteger(file.size) || file.size < 0 || !Number.isSafeInteger(file.parent_id) || file.parent_id! < 0) throw new RemoteError('Only CBZ files can be served in the comic catalog.', 400);
            return { id, name: file.name, size: file.size, folders: await folders(file.parent_id!) };
          })));
        }
        store.add(selected); // All or nothing if any selection could not be verified.
        onAdded();
      }
      return Response.json({ files: store.list() }, { headers });
    } catch (error) {
      return Response.json({ error: error instanceof RemoteError || error instanceof RequestError ? error.message : 'Could not update served files.' }, { status: error instanceof RemoteError || error instanceof RequestError ? error.status : 500, headers });
    }
  };
}
