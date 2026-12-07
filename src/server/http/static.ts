import { resolve, sep } from 'node:path';

// Keep page routes aligned with client/App.tsx. Prefix routes support folder browsing.
const pageRoutes = ['/', '/browse', '/put.io', '/served', '/metadata', '/catalog'];
export function createStaticHandler(dist: string) {
  return async (request: Request): Promise<Response> => {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    let pathname: string;
    try { pathname = decodeURIComponent(new URL(request.url).pathname); }
    catch { return new Response('Bad request', { status: 400 }); }
    const page = pathname.replace(/\/+$/, '') || '/';
    const browsing = pageRoutes.includes(page) || pathname.startsWith('/browse/') || pathname.startsWith('/put.io/');
    const path = browsing ? resolve(dist, 'index.html') : resolve(dist, `.${pathname}`);
    if (!path.startsWith(dist + sep) || pathname.includes('\0')) return new Response('Not found', { status: 404 });
    const file = Bun.file(path);
    if (!(await file.exists())) return new Response('Not found', { status: 404 });
    return new Response(file);
  };
}
