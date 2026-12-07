import { hostname } from 'node:os';
import { networkInterfaces } from 'node:os';

let hostCache: { key: string; until: number; hosts: Set<string> } | undefined;
export function allowedHosts(): Set<string> {
  const key = [process.env.PUBLIC_BASE_URL, process.env.ALLOWED_HOSTS].join('|');
  if (hostCache?.key === key && hostCache.until > Date.now()) return hostCache.hosts;
  const hosts = new Set(['localhost', '127.0.0.1', '[::1]', hostname().toLowerCase()]);
  for (const addresses of Object.values(networkInterfaces())) for (const address of addresses ?? []) hosts.add(address.family === 'IPv6' ? `[${address.address}]` : address.address);
  const configuredBase = process.env.PUBLIC_BASE_URL?.trim();
  if (configuredBase) {
    const url = new URL(configuredBase);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error('PUBLIC_BASE_URL must be an HTTP(S) URL without credentials, query or fragment');
    hosts.add(url.hostname.toLowerCase());
  }
  for (const host of (process.env.ALLOWED_HOSTS ?? '').split(',')) if (host.trim()) hosts.add(host.trim().toLowerCase());
  hostCache = { key, until: Date.now() + 60_000, hosts };
  return hosts;
}
export function trustedHost(request: Request, hosts?: Set<string>) {
  try { return (hosts ?? allowedHosts()).has(new URL(request.url).hostname.toLowerCase()); } catch { return false; }
}
export function sameOrigin(request: Request, publicBaseUrl = process.env.PUBLIC_BASE_URL): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try { return origin === new URL(request.url).origin || (!!publicBaseUrl && origin === new URL(publicBaseUrl).origin && new URL(request.url).host === new URL(publicBaseUrl).host); }
  catch { return false; }
}
export class RequestError extends Error { constructor(message: string, public status: number) { super(message); } }
export async function readJson(request: Request, maxBytes = 64_000): Promise<any> {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') throw new RequestError('Expected JSON', 415);
  if (Number(request.headers.get('content-length')) > maxBytes) throw new RequestError('Request too large', 413);
  if (!request.body) throw new RequestError('Invalid JSON', 400);
  const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
  try {
    while (true) { const { done, value } = await reader.read(); if (done) break; length += value.length; if (length > maxBytes) { await reader.cancel(); throw new RequestError('Request too large', 413); } chunks.push(value); }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RequestError('Invalid JSON', 400); }
}
