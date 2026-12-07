import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import ipaddr from 'ipaddr.js';
export function publicAddress(address: string) {
  try { return ipaddr.process(address.replace(/^\[|\]$/g, '')).range() === 'unicast'; } catch { return false; }
}
export async function resolveDownload(url: URL, resolver = lookup) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use a public HTTP or HTTPS URL without credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = await resolver(host, { all: true });
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw new Error('Downloads from private or reserved addresses are not allowed');
  return addresses[0];
}
// Connect to the validated address, preserving the original Host and TLS server name.
// A second DNS lookup cannot rebind the connection to an internal address.
export async function openDownload(source: URL, signal: AbortSignal, headerMs = 30_000, idleMs = 60_000, dependencies = { resolver: lookup, http: httpRequest, https: httpsRequest }): Promise<{ response: Response; url: URL }> {
  let url = source;
  for (let hop = 0; hop <= 5; hop++) {
    signal.throwIfAborted();
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    const address = await Promise.race([resolveDownload(url, dependencies.resolver), new Promise<never>((_, reject) => {
      dnsTimer = setTimeout(() => reject(new Error('DNS lookup timed out')), headerMs);
    })]).finally(() => clearTimeout(dnsTimer));
    signal.throwIfAborted();
    const response = await new Promise<Response>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? dependencies.https : dependencies.http)({
        protocol: url.protocol, hostname: address.address, family: address.family,
        port: url.port || undefined, servername: isIP(url.hostname.replace(/^\[|\]$/g, '')) ? undefined : url.hostname, path: url.pathname + url.search,
        headers: { Host: url.host, 'Accept-Encoding': 'identity' }, agent: false, signal,
      }, incoming => {
        clearTimeout(timer);

        const headers = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        try {
          const status = incoming.statusCode ?? 502;
          if ([204, 304].includes(status)) { incoming.resume(); resolve(new Response(null, { status, headers })); }
          else {
            const reader = (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>).getReader();
            const body = new ReadableStream<Uint8Array>({
              async pull(controller) {
                const idle = setTimeout(() => incoming.destroy(new Error('Download stalled')), idleMs);
                try { const part = await reader.read(); if (part.done) controller.close(); else controller.enqueue(part.value); }
                catch (error) { controller.error(error); }
                finally { clearTimeout(idle); }
              },
              async cancel() { await reader.cancel().catch(() => {}); },
            }, { highWaterMark: 0 });
            resolve(new Response(body, { status, headers }));
          }
        } catch (error) { incoming.destroy(); reject(error); }
      });
      const timer = setTimeout(() => request.destroy(new Error('Download connection timed out')), headerMs);
      request.on('error', error => { clearTimeout(timer); reject(error); }); request.end();
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url };
    const location = response.headers.get('location'); await response.body?.cancel();
    if (!location || hop === 5) throw new Error('Too many download redirects');
    url = new URL(location, url);
  }
  throw new Error('Download redirect failed');
}
