export type Fetcher = (url: string | URL, init?: RequestInit) => Promise<Response>;
export type RemoteFile = { id: number; name: string; parent_id: number | null; file_type: string; content_type: string; size: number };
export class RemoteError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}
export class PutioClient {
  constructor(private token: () => string | undefined = () => process.env.PUTIO_OAUTH_TOKEN, readonly fetcher: Fetcher = fetch) {}
  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const token = this.token()?.trim();
    if (!token) throw new RemoteError('put.io is not configured on the server.', 503);
    let response: Response;
    try {
      response = await this.fetcher(`https://api.put.io/v2${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
      });
    } catch { throw new RemoteError('Could not reach put.io. Try again.'); }
    if (!response.ok) {
      await response.body?.cancel();
      const messages: Record<number, string> = { 401: 'put.io rejected the server token.', 403: 'put.io denied access to this file.', 404: 'File no longer exists on put.io.', 429: 'put.io rate limit reached. Try again shortly.' };
      throw new RemoteError(messages[response.status] ?? 'put.io could not complete the request.', messages[response.status] ? response.status : 502);
    }
    try { return await response.json() as T; }
    catch { throw new RemoteError('Invalid response from put.io.'); }
  }
}
