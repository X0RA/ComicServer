const securityHeaders = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'Vary': 'Cookie',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function pageShell(title: string, heading: string, subtitle: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
    background: #282828; color: #ebdbb2;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px;
  }
  main {
    width: 100%; max-width: 360px; padding: 24px;
    background: #32302f; border: 1px solid #504945; border-radius: 6px;
  }
  h1 { margin: 0 0 6px; font-size: 16px; font-weight: 600; color: #ebdbb2; }
  p.sub { margin: 0 0 20px; font-size: 12px; color: #928374; line-height: 1.5; }
  form { display: grid; gap: 14px; }
  label { display: grid; gap: 6px; font-size: 12px; color: #bdae93; }
  input {
    width: 100%; padding: 9px 11px; border-radius: 4px;
    border: 1px solid #504945; background: #282828; color: #ebdbb2;
    font: inherit; font-size: 14px;
  }
  input:focus { outline: none; border-color: #d79921; }
  button {
    margin-top: 4px; padding: 10px 14px; border: 0; border-radius: 4px;
    background: #b8bb26; color: #282828; font: inherit; font-size: 14px; font-weight: 600;
    cursor: pointer;
  }
  button:hover { background: #98971a; }
  button:focus-visible { outline: 2px solid #d79921; outline-offset: 2px; }
  p.err {
    margin: 0; padding: 9px 11px; border-radius: 4px;
    border: 1px solid rgba(251, 73, 52, 0.45); background: rgba(251, 73, 52, 0.08);
    color: #fb4934; font-size: 12px; line-height: 1.4;
  }
</style>
</head>
<body>
  <main>
    <h1>${escapeHtml(heading)}</h1>
    <p class="sub">${escapeHtml(subtitle)}</p>
    ${body}
  </main>
</body>
</html>`;
}

export function renderSetupPage(options: { error?: string; username?: string; status?: number } = {}): Response {
  const { error, username = '', status = 200 } = options;
  const html = pageShell(
    'Initial Setup',
    'Create admin account',
    'Set a username and password to protect administration. This page is disabled permanently once saved.',
    `<form method="post" action="/setup" autocomplete="on">
      ${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ''}
      <label>Username<input name="username" type="text" required autofocus autocomplete="username" maxlength="64" value="${escapeHtml(username)}"></label>
      <label>Password<input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label>
      <label>Confirm password<input name="confirm" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label>
      <button type="submit">Save and continue</button>
    </form>`,
  );
  return new Response(html, { status, headers: securityHeaders });
}

export function renderLoginPage(options: { error?: string; username?: string; next?: string; status?: number } = {}): Response {
  const { error, username = '', next = '', status = 200 } = options;
  const html = pageShell(
    'Sign in',
    'Sign in',
    'Enter your credentials to continue.',
    `<form method="post" action="/login" autocomplete="on">
      ${next && next !== '/' ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ''}
      ${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ''}
      <label>Username<input name="username" type="text" required autofocus autocomplete="username" maxlength="64" value="${escapeHtml(username)}"></label>
      <label>Password<input name="password" type="password" required maxlength="128" autocomplete="current-password"></label>
      <button type="submit">Sign in</button>
    </form>`,
  );
  return new Response(html, { status, headers: securityHeaders });
}
