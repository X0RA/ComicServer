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
export function trustedForwardedProto(request: Request, trustProxy = process.env.TRUST_PROXY === 'true'): 'http' | 'https' | null {
  if (!trustProxy) return null;
  const proto = request.headers.get('x-forwarded-proto')?.split(',').map(v => v.trim().toLowerCase()).filter(Boolean).at(-1);
  return proto === 'https' || proto === 'http' ? proto : null;
}
export function matchesRequestOrigin(candidateOrigin: string, request: Request, publicBaseUrl = process.env.PUBLIC_BASE_URL, trustProxy = process.env.TRUST_PROXY === 'true'): boolean {
  try {
    const reqUrl = new URL(request.url);
    const proto = trustedForwardedProto(request, trustProxy);
    const effectiveOrigin = proto ? `${proto}://${reqUrl.host}` : reqUrl.origin;
    if (candidateOrigin === effectiveOrigin) return true;
    const configured = publicBaseUrl?.trim();
    if (configured) {
      const pubUrl = new URL(configured);
      if (candidateOrigin === pubUrl.origin && reqUrl.host === pubUrl.host) return true;
    }
    return false;
  } catch {
    return false;
  }
}
export function sameOrigin(request: Request, publicBaseUrl = process.env.PUBLIC_BASE_URL, trustProxy = process.env.TRUST_PROXY === 'true'): boolean {
  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  const origin = request.headers.get('origin');
  if (!origin) return true;
  return matchesRequestOrigin(origin, request, publicBaseUrl, trustProxy);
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
