import { trustedHost } from './request-policy';
import type { createAuthController } from '../auth/routes';

type Handler = (request: Request) => Response | Promise<Response>;
type MaybeHandler = (request: Request) => Response | null | Promise<Response | null>;

export type AppHandlers = {
  auth: ReturnType<typeof createAuthController>;
  catalog: Handler;
  publicFiles: Handler;
  remote: Handler;
  covers: Handler;
  metadata: Handler;
  served: Handler;
  putio: Handler;
  adminFiles: MaybeHandler;
  staticFiles: Handler;
  trustedHosts?: Set<string>;
};

export function createAppDispatcher(handlers: AppHandlers) {
  return async (request: Request): Promise<Response> => {
    if (!trustedHost(request, handlers.trustedHosts)) {
      return new Response('Unrecognized host', { status: 403 });
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    if (decodedPath.includes('\0')) {
      return new Response('Bad request', { status: 400 });
    }

    // Explicit public allowlist — each route terminates in its dedicated handler.
    if (decodedPath === '/contents.json') return handlers.catalog(request);
    if (decodedPath.startsWith('/files/')) return handlers.publicFiles(request);
    if (decodedPath.startsWith('/remote/')) return handlers.remote(request);
    if (decodedPath === '/setup' || decodedPath === '/setup/') return handlers.auth.handleSetup(request);
    if (decodedPath === '/login' || decodedPath === '/login/') return handlers.auth.handleLogin(request);
    if (decodedPath === '/logout' || decodedPath === '/logout/') return handlers.auth.handleLogout(request);

    // Default-deny: everything else (all /api/*, all admin HTML/JS/CSS) requires authentication.
    const session = handlers.auth.authenticate(request);
    if (!session) {
      return handlers.auth.unauthenticatedResponse(request, decodedPath);
    }

    let response: Response;
    if (decodedPath === '/api/covers') response = await handlers.covers(request);
    else if (decodedPath === '/api/metadata') response = await handlers.metadata(request);
    else if (decodedPath === '/api/served') response = await handlers.served(request);
    else if (decodedPath.startsWith('/api/putio/')) response = await handlers.putio(request);
    else if (decodedPath === '/api/manage' || decodedPath === '/api/files' || decodedPath.startsWith('/api/files/')) {
      response = (await handlers.adminFiles(request)) ?? new Response('Method not allowed', { status: 405 });
    } else if (decodedPath === '/api' || decodedPath.startsWith('/api/')) {
      response = Response.json({ error: 'Not found' }, { status: 404 });
    } else {
      response = await handlers.staticFiles(request);
    }
    return handlers.auth.protectResponse(response);
  };
}
