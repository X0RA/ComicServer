export async function adminFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.status === 401 && response.headers.get('X-Auth-Required') === '1') {
    const current = `${window.location.pathname}${window.location.search}`;
    const target = current && current !== '/' && !current.startsWith('/login') && !current.startsWith('/setup')
      ? `/login?next=${encodeURIComponent(current)}`
      : '/login';
    window.location.assign(target);
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
  }
  return response;
}
