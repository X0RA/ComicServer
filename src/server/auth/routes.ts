import { matchesRequestOrigin, sameOrigin, trustedForwardedProto } from '../http/request-policy';
import { renderLoginPage, renderSetupPage } from './pages';
import type { AuthStore } from './store';

const SECURE_COOKIE = '__Host-comic_session';
const PLAIN_COOKIE = 'comic_session';
const PAGE_ROUTES = new Set(['/', '/browse', '/put.io', '/served', '/metadata', '/catalog']);
const MAX_FORM_BYTES = 8_192;
const MAX_CONCURRENT_HASHES = 2;
const MAX_QUEUED_HASHES = 8;

const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES_PER_ACCOUNT = 10;
const MAX_FAILURES_PER_IP = 25;
const GLOBAL_PRESSURE_THRESHOLD = 100;
const PRESSURE_FAILURES_PER_ACCOUNT = 3;
const PRESSURE_FAILURES_PER_IP = 5;
const MAX_RATE_KEYS = 2_000;

export type AuthControllerOptions = {
  trustProxy?: boolean;
  publicBaseUrl?: string;
  getClientIp?: (request: Request) => string;
  now?: () => number;
  maxRateKeys?: number;
  globalPressureThreshold?: number;
};

export function isAdminPagePath(decodedPath: string): boolean {
  const page = decodedPath.replace(/\/+$/, '') || '/';
  return PAGE_ROUTES.has(page) || decodedPath.startsWith('/browse/') || decodedPath.startsWith('/put.io/');
}

export function sanitizeNext(raw: string | null | undefined, requestUrl: string): string {
  if (!raw || typeof raw !== 'string') return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /[\x00-\x1f\x7f]/.test(raw)) return '/';
  try {
    const origin = new URL(requestUrl).origin;
    const parsed = new URL(raw, origin);
    if (parsed.origin !== origin || parsed.pathname.startsWith('//')) return '/';
    const decoded = decodeURIComponent(parsed.pathname);
    if (decoded.includes('\0') || decoded.startsWith('//') || !isAdminPagePath(decoded)) return '/';
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '/';
  }
}

export function isSecureRequest(request: Request, trustProxy: boolean, publicBaseUrl?: string): boolean {
  try {
    const url = new URL(request.url);
    if (url.protocol === 'https:') return true;
    if (trustedForwardedProto(request, trustProxy) === 'https') return true;
    const configured = publicBaseUrl?.trim();
    if (configured) {
      const pub = new URL(configured);
      if (pub.protocol === 'https:' && pub.host === url.host) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function parseAllCookies(header: string | null): [string, string][] {
  if (!header) return [];
  const pairs: [string, string][] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key && value) pairs.push([key, value]);
  }
  return pairs;
}

export function getSessionToken(request: Request, secure: boolean): string {
  const target = secure ? SECURE_COOKIE : PLAIN_COOKIE;
  for (const [key, value] of parseAllCookies(request.headers.get('cookie'))) {
    if (key === target) return value;
  }
  return '';
}

export function getAllSessionTokens(request: Request): string[] {
  const tokens = new Set<string>();
  for (const [key, value] of parseAllCookies(request.headers.get('cookie'))) {
    if (key === SECURE_COOKIE || key === PLAIN_COOKIE) tokens.add(value);
  }
  return [...tokens];
}

function sessionCookieHeader(token: string, maxAgeSeconds: number, secure: boolean): string {
  const name = secure ? SECURE_COOKIE : PLAIN_COOKIE;
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

function clearCookieHeaders(secure: boolean): string[] {
  const cookies = [`${PLAIN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`];
  if (secure) cookies.push(`${SECURE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`);
  return cookies;
}

export function checkSameSiteRequest(request: Request, publicBaseUrl?: string, trustProxy = false): boolean {
  if (!sameOrigin(request, publicBaseUrl, trustProxy)) return false;
  if (!request.headers.get('origin')) {
    const referer = request.headers.get('referer');
    if (referer) {
      try {
        if (!matchesRequestOrigin(new URL(referer).origin, request, publicBaseUrl, trustProxy)) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

async function readFormBody(request: Request): Promise<URLSearchParams | null> {
  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') return null;
  if (Number(request.headers.get('content-length')) > MAX_FORM_BYTES) return null;
  if (!request.body) return new URLSearchParams();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_FORM_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export class SlidingLimiter {
  private entries = new Map<string, number[]>();
  private globalEvents: number[] = [];

  constructor(private maxKeys = MAX_RATE_KEYS) {}

  private pruneList(list: number[], now: number): number[] {
    const cutoff = now - RATE_WINDOW_MS;
    return list.filter(ts => ts > cutoff);
  }

  private pruneKey(key: string, now: number): number[] {
    const list = this.entries.get(key);
    if (!list) return [];
    const kept = this.pruneList(list, now);
    if (kept.length) this.entries.set(key, kept);
    else this.entries.delete(key);
    return kept;
  }

  private sweepExpired(now: number): void {
    const cutoff = now - RATE_WINDOW_MS;
    for (const [key, list] of this.entries) {
      const kept = list.filter(ts => ts > cutoff);
      if (kept.length) this.entries.set(key, kept);
      else this.entries.delete(key);
    }
  }

  retryAfterSeconds(key: string, limit: number, now: number): number {
    const kept = this.pruneKey(key, now);
    if (kept.length < limit) return 0;
    return Math.max(1, Math.ceil((kept[0] + RATE_WINDOW_MS - now) / 1000));
  }

  globalFailureCount(now: number): number {
    this.globalEvents = this.pruneList(this.globalEvents, now);
    return this.globalEvents.length;
  }

  record(key: string, now: number): void {
    const kept = this.pruneKey(key, now);
    kept.push(now);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxKeys) {
      this.sweepExpired(now);
      while (this.entries.size >= this.maxKeys) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, kept);
  }

  recordGlobal(now: number): void {
    this.globalEvents = this.pruneList(this.globalEvents, now);
    this.globalEvents.push(now);
  }

  clear(key: string): void {
    this.entries.delete(key);
  }
}

function applyProtectedHeaders(headers: Headers): void {
  headers.set('Cache-Control', 'private, no-store');
  const vary = headers.get('Vary');
  if (!vary) headers.set('Vary', 'Cookie');
  else if (!vary.toLowerCase().split(',').map(v => v.trim()).includes('cookie')) headers.set('Vary', `${vary}, Cookie`);
}

export function protectResponse(response: Response): Response {
  try {
    applyProtectedHeaders(response.headers);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    applyProtectedHeaders(headers);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

export function createAuthController(store: AuthStore, options: AuthControllerOptions = {}) {
  const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY === 'true';
  const publicBaseUrl = () => options.publicBaseUrl ?? process.env.PUBLIC_BASE_URL;
  const now = () => (options.now ? options.now() : Date.now());
  const limiter = new SlidingLimiter(options.maxRateKeys);
  let activeHashes = 0;
  const hashQueue: (() => void)[] = [];

  async function withHashSlot<T>(fn: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }> {
    if (activeHashes >= MAX_CONCURRENT_HASHES) {
      if (hashQueue.length >= MAX_QUEUED_HASHES) return { busy: true };
      await new Promise<void>(resolve => hashQueue.push(resolve));
    }
    activeHashes++;
    try {
      return { busy: false, value: await fn() };
    } finally {
      activeHashes--;
      hashQueue.shift()?.();
    }
  }

  function clientIp(request: Request): string {
    if (trustProxy) {
      // Standard reverse proxies append the peer IP; read the rightmost entry added by the trusted hop.
      const forwarded = request.headers.get('x-forwarded-for')?.split(',').map(v => v.trim()).filter(Boolean).at(-1);
      if (forwarded) return forwarded;
    }
    return options.getClientIp?.(request) || 'unknown';
  }

  function redirect(location: string, status: 302 | 303 = 302, cookies: string[] = []): Response {
    const headers = new Headers({
      Location: location,
      'Cache-Control': 'private, no-store',
      Vary: 'Cookie',
    });
    for (const cookie of cookies) headers.append('Set-Cookie', cookie);
    return new Response(null, { status, headers });
  }

  function authenticate(request: Request): { username: string } | null {
    const secure = isSecureRequest(request, trustProxy, publicBaseUrl());
    const token = getSessionToken(request, secure);
    if (!token) return null;
    return store.validateSession(token, now());
  }

  function unauthenticatedResponse(request: Request, decodedPath: string): Response {
    const accept = request.headers.get('accept') ?? '';
    const wantsHtml = accept.includes('text/html') || accept.includes('*/*') || accept === '';
    const isApi = decodedPath === '/api' || decodedPath.startsWith('/api/');
    if (!isApi && ['GET', 'HEAD'].includes(request.method) && isAdminPagePath(decodedPath) && wantsHtml) {
      if (!store.hasAdmin()) return redirect('/setup', 302);
      const url = new URL(request.url);
      const next = sanitizeNext(`${url.pathname}${url.search}`, request.url);
      const location = next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`;
      return redirect(location, 302);
    }
    return Response.json(
      { error: 'Authentication required', code: 'AUTH_REQUIRED' },
      {
        status: 401,
        headers: {
          'Cache-Control': 'private, no-store',
          Vary: 'Cookie',
          'X-Auth-Required': '1',
        },
      },
    );
  }

  async function handleSetup(request: Request): Promise<Response> {
    if (store.hasAdmin()) {
      if (['GET', 'HEAD'].includes(request.method)) {
        return redirect(authenticate(request) ? '/' : '/login', 302);
      }
      return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers: renderSetupPage().headers });
    if (request.method === 'GET') return renderSetupPage();
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD, POST', 'Cache-Control': 'private, no-store' } });
    }
    if (!checkSameSiteRequest(request, publicBaseUrl(), trustProxy)) {
      return renderSetupPage({ error: 'Cross-site request rejected.', status: 403 });
    }
    const form = await readFormBody(request);
    if (!form) return renderSetupPage({ error: 'Invalid form submission.', status: 400 });
    const username = (form.get('username') ?? '').trim();
    const password = form.get('password') ?? '';
    const confirm = form.get('confirm') ?? '';
    if (!username || username.length > 64 || /[\x00-\x1f\x7f]/.test(username)) {
      return renderSetupPage({ error: 'Enter a valid username (1–64 characters).', username, status: 400 });
    }
    if (password.length < 8 || password.length > 128) {
      return renderSetupPage({ error: 'Password must be between 8 and 128 characters.', username, status: 400 });
    }
    if (password !== confirm) {
      return renderSetupPage({ error: 'Passwords do not match.', username, status: 400 });
    }
    let created: { username: string; credentialHash: string } | null;
    try {
      const slot = await withHashSlot(() => store.createAdmin(username, password, now()));
      if (slot.busy) {
        const response = renderSetupPage({ error: 'Server is busy. Try again in a moment.', username, status: 429 });
        response.headers.set('Retry-After', '2');
        return response;
      }
      created = slot.value;
    } catch {
      return renderSetupPage({ error: 'Could not save admin account. Check server storage and try again.', username, status: 500 });
    }
    if (!created) return redirect('/login', 303);
    const session = store.createSession(created.username, created.credentialHash, now());
    const secure = isSecureRequest(request, trustProxy, publicBaseUrl());
    return redirect('/', 303, [sessionCookieHeader(session.token, session.maxAgeSeconds, secure)]);
  }

  async function handleLogin(request: Request): Promise<Response> {
    if (!store.hasAdmin()) {
      if (['GET', 'HEAD'].includes(request.method)) return redirect('/setup', 302);
      return redirect('/setup', 303);
    }
    const url = new URL(request.url);
    const queryNext = sanitizeNext(url.searchParams.get('next'), request.url);
    if (['GET', 'HEAD'].includes(request.method)) {
      if (authenticate(request)) return redirect(queryNext, 302);
      const page = renderLoginPage({ next: queryNext });
      return request.method === 'HEAD' ? new Response(null, { status: 200, headers: page.headers }) : page;
    }
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD, POST', 'Cache-Control': 'private, no-store' } });
    }
    if (!checkSameSiteRequest(request, publicBaseUrl(), trustProxy)) {
      return renderLoginPage({ error: 'Cross-site request rejected.', next: queryNext, status: 403 });
    }
    const form = await readFormBody(request);
    if (!form) return renderLoginPage({ error: 'Invalid form submission.', next: queryNext, status: 400 });
    const username = (form.get('username') ?? '').trim();
    const password = form.get('password') ?? '';
    const next = sanitizeNext(form.get('next') ?? url.searchParams.get('next'), request.url);

    const ts = now();
    const ip = clientIp(request);
    const accountKey = `acct:${ip}:${username.toLowerCase()}`;
    const ipKey = `ip:${ip}`;
    // Under distributed brute-force pressure, tighten per-IP limits without locking out clean IPs.
    const underPressure = limiter.globalFailureCount(ts) >= (options.globalPressureThreshold ?? GLOBAL_PRESSURE_THRESHOLD);
    const accountLimit = underPressure ? PRESSURE_FAILURES_PER_ACCOUNT : MAX_FAILURES_PER_ACCOUNT;
    const ipLimit = underPressure ? PRESSURE_FAILURES_PER_IP : MAX_FAILURES_PER_IP;
    const retryAfter = Math.max(
      limiter.retryAfterSeconds(accountKey, accountLimit, ts),
      limiter.retryAfterSeconds(ipKey, ipLimit, ts),
    );
    if (retryAfter > 0) {
      const response = renderLoginPage({ error: 'Too many failed attempts. Please wait and try again.', username, next, status: 429 });
      response.headers.set('Retry-After', String(retryAfter));
      return response;
    }
    const slot = await withHashSlot(() => store.verifyCredentials(username, password));
    if (slot.busy) {
      const response = renderLoginPage({ error: 'Too many login requests. Try again in a moment.', username, next, status: 429 });
      response.headers.set('Retry-After', '2');
      return response;
    }
    const verified = slot.value;
    if (!verified) {
      limiter.record(accountKey, ts);
      limiter.record(ipKey, ts);
      limiter.recordGlobal(ts);
      return renderLoginPage({ error: 'Invalid username or password.', username, next, status: 401 });
    }

    limiter.clear(accountKey);
    for (const previousToken of getAllSessionTokens(request)) store.revokeSession(previousToken);
    const session = store.createSession(verified.username, verified.credentialHash, ts);
    const secure = isSecureRequest(request, trustProxy, publicBaseUrl());
    return redirect(next, 303, [sessionCookieHeader(session.token, session.maxAgeSeconds, secure)]);
  }

  function handleLogout(request: Request): Response {
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST', 'Cache-Control': 'private, no-store' } });
    }
    if (!checkSameSiteRequest(request, publicBaseUrl(), trustProxy)) {
      return new Response('Forbidden', { status: 403, headers: { 'Cache-Control': 'private, no-store' } });
    }
    for (const token of getAllSessionTokens(request)) store.revokeSession(token);
    const secure = isSecureRequest(request, trustProxy, publicBaseUrl());
    const cookies = clearCookieHeaders(secure);
    if ((request.headers.get('accept') ?? '').includes('application/json')) {
      const headers = new Headers({ 'Cache-Control': 'private, no-store', Vary: 'Cookie' });
      for (const cookie of cookies) headers.append('Set-Cookie', cookie);
      return new Response(null, { status: 204, headers });
    }
    return redirect(store.hasAdmin() ? '/login' : '/setup', 303, cookies);
  }

  return {
    authenticate,
    unauthenticatedResponse,
    handleSetup,
    handleLogin,
    handleLogout,
    protectResponse,
  };
}
