import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AuthStore } from '../../src/server/auth/store';
import { SlidingLimiter, createAuthController, isSecureRequest, sanitizeNext } from '../../src/server/auth/routes';
import { createAppDispatcher } from '../../src/server/http/dispatch';
import { createPublicFilesHandler } from '../../src/server/files/routes';
import { createStaticHandler } from '../../src/server/http/static';

async function createTestApp(options: {
  now?: () => number;
  trustProxy?: boolean;
  publicBaseUrl?: string;
  putioStatus?: number;
  globalPressureThreshold?: number;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'comic-auth-'));
  const pub = join(dir, 'public');
  const dist = join(dir, 'dist');
  await mkdir(pub);
  await mkdir(join(dist, 'assets'), { recursive: true });
  await writeFile(join(pub, 'sample.cbz'), 'cbz-bytes');
  await writeFile(join(dist, 'index.html'), '<html>SECRET_ADMIN_HTML</html>');
  await writeFile(join(dist, 'assets/index.js'), 'console.log("SECRET_ADMIN_JS");');

  const store = new AuthStore(':memory:');
  const auth = createAuthController(store, {
    trustProxy: options.trustProxy ?? false,
    publicBaseUrl: options.publicBaseUrl,
    getClientIp: () => '127.0.0.1',
    now: options.now,
    globalPressureThreshold: options.globalPressureThreshold,
  });
  const dispatch = createAppDispatcher({
    auth,
    catalog: () => Response.json({ id: 'root', children: [] }, { headers: { 'Access-Control-Allow-Origin': '*' } }),
    publicFiles: createPublicFilesHandler(pub),
    remote: () => new Response('remote-bytes', { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } }),
    covers: () => new Response('cover-bytes', { status: 200 }),
    metadata: () => Response.json({ files: [] }),
    served: () => Response.json({ files: [] }),
    putio: () => Response.json(
      options.putioStatus === 401 ? { error: 'put.io rejected token' } : { files: [] },
      { status: options.putioStatus ?? 200 },
    ),
    adminFiles: () => Response.json([{ name: 'sample.cbz' }]),
    staticFiles: createStaticHandler(dist),
    trustedHosts: new Set(['localhost', '127.0.0.1', 'comics.example.com', '192.168.1.10']),
  });
  return {
    store,
    dispatch,
    cleanup: async () => { store.close(); await rm(dir, { recursive: true, force: true }); },
  };
}

function formPost(url: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: new URL(url).origin, ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

test('first-run setup is one-time, public content stays open (including HEAD), and admin UI/APIs never leak', async () => {
  const { dispatch, cleanup } = await createTestApp();
  try {
    // Public routes work before setup, including HEAD with accurate Content-Length & Content-Type.
    expect((await dispatch(new Request('http://localhost/contents.json'))).status).toBe(200);
    const fileRes = await dispatch(new Request('http://localhost/files/sample.cbz'));
    expect(fileRes.status).toBe(200);
    expect(await fileRes.text()).toBe('cbz-bytes');
    const headRes = await dispatch(new Request('http://localhost/files/sample.cbz', { method: 'HEAD' }));
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-length')).toBe('9');
    expect(headRes.headers.get('content-type')).toBeTruthy();
    expect(await headRes.text()).toBe('');
    expect((await dispatch(new Request('http://localhost/files/sample.cbz', { method: 'POST' }))).status).toBe(405);
    expect((await dispatch(new Request('http://localhost/remote/123'))).status).toBe(200);

    // Unauthenticated navigation redirects to /setup; trailing slashes on /setup/ and /login/ also work.
    const rootRes = await dispatch(new Request('http://localhost/', { headers: { Accept: 'text/html' } }));
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get('location')).toBe('/setup');

    const loginBeforeSetup = await dispatch(new Request('http://localhost/login/', { headers: { Accept: 'text/html' } }));
    expect(loginBeforeSetup.status).toBe(302);
    expect(loginBeforeSetup.headers.get('location')).toBe('/setup');

    for (const path of ['/index.html', '/assets/index.js', '/api/files', '/%61pi/files', '/api/manage', '/api/metadata', '/api/covers', '/api/served', '/api/putio/files']) {
      const res = await dispatch(new Request(`http://localhost${path}`));
      expect(res.status).toBe(401);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      expect(res.headers.get('x-auth-required')).toBe('1');
      const body = await res.text();
      expect(body).not.toContain('SECRET_ADMIN');
    }

    // Protected OPTIONS/HEAD and malformed/traversal paths cannot bypass.
    expect((await dispatch(new Request('http://localhost/api/files', { method: 'OPTIONS' }))).status).toBe(401);
    expect((await dispatch(new Request('http://localhost/api/metadata', { method: 'HEAD' }))).status).toBe(401);
    expect((await dispatch(new Request('http://localhost/%c0%af'))).status).toBe(400);
    expect((await dispatch(new Request('http://localhost/files/..%2f..%2fdist/index.html'))).status).toBe(404);

    // Setup page renders standalone form without admin content.
    const setupGet = await dispatch(new Request('http://localhost/setup/'));
    expect(setupGet.status).toBe(200);
    expect(setupGet.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(setupGet.headers.get('referrer-policy')).toBe('same-origin');
    const setupHtml = await setupGet.text();
    expect(setupHtml).toContain('Create admin account');
    expect(setupHtml).not.toContain('SECRET_ADMIN');

    // Validation rejects short/mismatched passwords.
    expect((await dispatch(formPost('http://localhost/setup', { username: 'admin', password: 'short', confirm: 'short' }))).status).toBe(400);
    expect((await dispatch(formPost('http://localhost/setup', { username: 'admin', password: 'password123', confirm: 'different123' }))).status).toBe(400);

    // Concurrent setup race: only one request succeeds and receives a session cookie.
    const [r1, r2] = await Promise.all([
      dispatch(formPost('http://localhost/setup', { username: 'admin', password: 'password123', confirm: 'password123' })),
      dispatch(formPost('http://localhost/setup', { username: 'second', password: 'password123', confirm: 'password123' })),
    ]);
    const winner = r1.headers.get('location') === '/' ? r1 : r2;
    const loser = winner === r1 ? r2 : r1;
    expect(winner.status).toBe(303);
    expect(winner.headers.get('location')).toBe('/');
    const cookie = winner.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toStartWith('comic_session=');
    expect(loser.headers.get('set-cookie')).toBeNull();
    expect([303, 404]).toContain(loser.status);

    // Setup is permanently closed afterwards.
    expect((await dispatch(formPost('http://localhost/setup', { username: 'hacker', password: 'password123', confirm: 'password123' }))).status).toBe(404);
    const setupAgainAnon = await dispatch(new Request('http://localhost/setup'));
    expect(setupAgainAnon.status).toBe(302);
    expect(setupAgainAnon.headers.get('location')).toBe('/login');

    // Authenticated requests succeed with private, no-store + Vary: Cookie.
    const authedHome = await dispatch(new Request('http://localhost/', { headers: { Cookie: cookie } }));
    expect(authedHome.status).toBe(200);
    expect(authedHome.headers.get('cache-control')).toBe('private, no-store');
    expect(authedHome.headers.get('vary')).toContain('Cookie');
    expect(await authedHome.text()).toContain('SECRET_ADMIN_HTML');

    const authedJs = await dispatch(new Request('http://localhost/assets/index.js', { headers: { Cookie: cookie } }));
    expect(authedJs.status).toBe(200);
    expect(authedJs.headers.get('cache-control')).toBe('private, no-store');
    expect(await authedJs.text()).toContain('SECRET_ADMIN_JS');
  } finally {
    await cleanup();
  }
});

test('non-conflict SQLite write failure during setup returns 500 instead of redirecting to /login', async () => {
  const { store, dispatch, cleanup } = await createTestApp();
  try {
    store.createAdmin = async () => { throw new Error('SQLITE_FULL: database or disk is full'); };
    const res = await dispatch(formPost('http://localhost/setup', { username: 'admin', password: 'password123', confirm: 'password123' }));
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('Could not save admin account');
  } finally {
    await cleanup();
  }
});

test('login, logout, sliding/absolute expiry, CSRF, rate limiting, and upstream put.io 401 separation', async () => {
  let clock = 1_700_000_000_000;
  const { store, dispatch, cleanup } = await createTestApp({ now: () => clock, putioStatus: 401 });
  try {
    await store.createAdmin('admin', 'correct-horse-battery', clock);

    // Unauthenticated page navigation redirects to /login?next=...
    const navRes = await dispatch(new Request('http://localhost/metadata?q=solanin', { headers: { Accept: 'text/html' } }));
    expect(navRes.status).toBe(302);
    expect(navRes.headers.get('location')).toBe('/login?next=%2Fmetadata%3Fq%3Dsolanin');

    // CSRF checks reject cross-origin Origin, cross-site Sec-Fetch-Site, and cross-origin Referer.
    expect((await dispatch(formPost('http://localhost/login', { username: 'admin', password: 'correct-horse-battery' }, { Origin: 'https://evil.example' }))).status).toBe(403);
    expect((await dispatch(formPost('http://localhost/login', { username: 'admin', password: 'correct-horse-battery' }, { 'Sec-Fetch-Site': 'cross-site' }))).status).toBe(403);
    expect((await dispatch(new Request('http://localhost/logout', { method: 'POST', headers: { Referer: 'https://evil.example/page' } }))).status).toBe(403);

    // Wrong password returns 401; valid login returns 303 to next with session cookie.
    expect((await dispatch(formPost('http://localhost/login', { username: 'admin', password: 'wrong-password' }))).status).toBe(401);
    const loginRes = await dispatch(formPost('http://localhost/login', { username: 'admin', password: 'correct-horse-battery', next: '/metadata?q=solanin' }));
    expect(loginRes.status).toBe(303);
    expect(loginRes.headers.get('location')).toBe('/metadata?q=solanin');
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toStartWith('comic_session=');

    // Upstream put.io 401 does NOT carry X-Auth-Required so client does not log admin out.
    const putioRes = await dispatch(new Request('http://localhost/api/putio/files', { headers: { Cookie: cookie } }));
    expect(putioRes.status).toBe(401);
    expect(putioRes.headers.get('x-auth-required')).toBeNull();

    // Logout revokes the session immediately.
    const logoutRes = await dispatch(new Request('http://localhost/logout', { method: 'POST', headers: { Cookie: cookie, Origin: 'http://localhost' } }));
    expect(logoutRes.status).toBe(303);
    expect(logoutRes.headers.get('location')).toBe('/login');
    expect((await dispatch(new Request('http://localhost/api/files', { headers: { Cookie: cookie } }))).status).toBe(401);

    // Sliding idle session survives 10 days when active every 3 days, then expires after 30-day absolute TTL.
    const login2 = await dispatch(formPost('http://localhost/login', { username: 'admin', password: 'correct-horse-battery' }));
    const cookie2 = login2.headers.get('set-cookie')?.split(';')[0] ?? '';
    for (let day = 3; day <= 27; day += 3) {
      clock += 3 * 24 * 60 * 60 * 1000;
      expect((await dispatch(new Request('http://localhost/api/files', { headers: { Cookie: cookie2 } }))).status).toBe(200);
    }
    clock += 4 * 24 * 60 * 60 * 1000; // Past 30-day absolute expiry
    expect((await dispatch(new Request('http://localhost/api/files', { headers: { Cookie: cookie2 } }))).status).toBe(401);

    // Idle timeout expires after 8 days of inactivity.
    const login3 = await dispatch(formPost('http://localhost/login', { username: 'admin', password: 'correct-horse-battery' }));
    const cookie3 = login3.headers.get('set-cookie')?.split(';')[0] ?? '';
    clock += 8 * 24 * 60 * 60 * 1000;
    expect((await dispatch(new Request('http://localhost/api/files', { headers: { Cookie: cookie3 } }))).status).toBe(401);

    // Rate limiting triggers 429 after 10 failed attempts for the same IP+username.
    for (let i = 0; i < 10; i++) {
      const attempt = await dispatch(formPost('http://localhost/login', { username: 'admin', password: 'wrong-password' }));
      expect(attempt.status).toBe(401);
    }
    const blocked = await dispatch(formPost('http://localhost/login', { username: 'admin', password: 'correct-horse-battery' }));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
  } finally {
    await cleanup();
  }
});

test('TRUST_PROXY supports HTTPS forwarded proto, __Host- isolation, multi-cookie revocation, and resists X-Forwarded-For spoofing', async () => {
  const { store, dispatch, cleanup } = await createTestApp({ trustProxy: true });
  try {
    // Setup works behind a TLS proxy without PUBLIC_BASE_URL when X-Forwarded-Proto: https matches Origin.
    // Plain http:// Origin is rejected when trusted proxy reports https.
    expect((await dispatch(new Request('http://comics.example.com/setup', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'http://comics.example.com',
        'X-Forwarded-Proto': 'https',
      },
      body: new URLSearchParams({ username: 'admin', password: 'password123', confirm: 'password123' }).toString(),
    }))).status).toBe(403);

    const setupRes = await dispatch(new Request('http://comics.example.com/setup', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://comics.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '203.0.113.10',
      },
      body: new URLSearchParams({ username: 'admin', password: 'password123', confirm: 'password123' }).toString(),
    }));
    expect(setupRes.status).toBe(303);
    const setCookie = setupRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toStartWith('__Host-comic_session=');
    expect(setCookie).toContain('Secure');
    const secureCookie = setCookie.split(';')[0];

    // Mint an HTTP session token too, and verify HTTPS rejects plain comic_session.
    const admin = store.getAdmin()!;
    const httpSession = store.createSession(admin.username, 'ignored');
    expect((await dispatch(new Request('http://comics.example.com/api/files', {
      headers: { Cookie: `comic_session=${httpSession.token}`, 'X-Forwarded-Proto': 'https' },
    }))).status).toBe(401);
    expect((await dispatch(new Request('http://comics.example.com/api/files', {
      headers: { Cookie: secureCookie, 'X-Forwarded-Proto': 'https' },
    }))).status).toBe(200);

    // Logout with both cookies present revokes both tokens in SQLite.
    const httpLogin = await dispatch(formPost('http://192.168.1.10/login', { username: 'admin', password: 'password123' }));
    const plainCookie = httpLogin.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(plainCookie).toStartWith('comic_session=');
    const logoutRes = await dispatch(new Request('http://comics.example.com/logout', {
      method: 'POST',
      headers: {
        Origin: 'https://comics.example.com',
        'X-Forwarded-Proto': 'https',
        Cookie: `${secureCookie}; ${plainCookie}`,
      },
    }));
    expect(logoutRes.status).toBe(303);
    expect((await dispatch(new Request('http://comics.example.com/api/files', { headers: { Cookie: secureCookie, 'X-Forwarded-Proto': 'https' } }))).status).toBe(401);
    expect((await dispatch(new Request('http://192.168.1.10/api/files', { headers: { Cookie: plainCookie } }))).status).toBe(401);

    // Spoofing the leftmost X-Forwarded-For entry cannot bypass rate limiting on the rightmost proxy-appended IP.
    for (let i = 0; i < 10; i++) {
      const attempt = await dispatch(new Request('http://comics.example.com/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'https://comics.example.com',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-For': `198.51.100.${i + 1}, 203.0.113.99`,
        },
        body: new URLSearchParams({ username: 'admin', password: 'wrong-password' }).toString(),
      }));
      expect(attempt.status).toBe(401);
    }
    const rateLimited = await dispatch(new Request('http://comics.example.com/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://comics.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '198.51.100.250, 203.0.113.99',
      },
      body: new URLSearchParams({ username: 'admin', password: 'password123' }).toString(),
    }));
    expect(rateLimited.status).toBe(429);
  } finally {
    await cleanup();
  }
});

test('SlidingLimiter keeps global counter intact across key evictions and never locks out clean IPs', async () => {
  const limiter = new SlidingLimiter(3);
  const now = 1_700_000_000_000;
  for (let i = 0; i < 10; i++) {
    limiter.record(`ip:${i}`, now + i);
    limiter.recordGlobal(now + i);
  }
  expect(limiter.globalFailureCount(now + 10)).toBe(10);
  expect(limiter.retryAfterSeconds('ip:clean', 3, now + 10)).toBe(0);

  // Under distributed attack pressure, attacking IPs tighten to 3 attempts while clean admin IPs still succeed.
  const { store, dispatch, cleanup } = await createTestApp({ trustProxy: true, globalPressureThreshold: 4 });
  try {
    await store.createAdmin('admin', 'password123');
    const postLogin = (ip: string, password: string) => dispatch(new Request('http://comics.example.com/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://comics.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': ip,
      },
      body: new URLSearchParams({ username: 'admin', password }).toString(),
    }));
    for (let i = 0; i < 4; i++) expect((await postLogin(`198.51.100.${i + 1}`, 'wrong-password')).status).toBe(401);
    // New attacking IP is now rate-limited after 3 failures (tightened from 10).
    for (let i = 0; i < 3; i++) expect((await postLogin('198.51.100.50', 'wrong-password')).status).toBe(401);
    expect((await postLogin('198.51.100.50', 'password123')).status).toBe(429);
    // Clean admin IP is never locked out.
    const cleanLogin = await postLogin('203.0.113.77', 'password123');
    expect(cleanLogin.status).toBe(303);
    expect(cleanLogin.headers.get('set-cookie')).toStartWith('__Host-comic_session=');
  } finally {
    await cleanup();
  }
});

test('sanitizeNext blocks open redirects/double-slashes and isSecureRequest avoids LAN HTTP cookie loops', () => {
  expect(sanitizeNext('/metadata?q=test', 'http://localhost/login')).toBe('/metadata?q=test');
  expect(sanitizeNext('/browse/GIGANT', 'http://localhost/login')).toBe('/browse/GIGANT');
  expect(sanitizeNext('/browse/..//', 'http://localhost/login')).toBe('/');
  expect(sanitizeNext('//evil.example/phish', 'http://localhost/login')).toBe('/');
  expect(sanitizeNext('/\\evil.example', 'http://localhost/login')).toBe('/');
  expect(sanitizeNext('https://evil.example/', 'http://localhost/login')).toBe('/');
  expect(sanitizeNext('/assets/index.js', 'http://localhost/login')).toBe('/');
  expect(sanitizeNext('/unknown', 'http://localhost/login')).toBe('/');

  // Direct HTTPS is secure; LAN HTTP is not secure even when PUBLIC_BASE_URL is HTTPS on another host.
  expect(isSecureRequest(new Request('https://comics.example.com/login'), false)).toBe(true);
  expect(isSecureRequest(new Request('http://192.168.1.10:3000/login'), false, 'https://comics.example.com')).toBe(false);
  expect(isSecureRequest(new Request('http://comics.example.com/login'), false, 'https://comics.example.com')).toBe(true);
  // X-Forwarded-Proto is only honored when TRUST_PROXY=true, using rightmost hop.
  expect(isSecureRequest(new Request('http://localhost/login', { headers: { 'X-Forwarded-Proto': 'https' } }), false)).toBe(false);
  expect(isSecureRequest(new Request('http://localhost/login', { headers: { 'X-Forwarded-Proto': 'https' } }), true)).toBe(true);
  expect(isSecureRequest(new Request('http://localhost/login', { headers: { 'X-Forwarded-Proto': 'https, http' } }), true)).toBe(false);
});
