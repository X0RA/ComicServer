import { useEffect, useRef, useState } from 'react';
import { CatalogPage } from './pages/CatalogPage';
import { MetadataPage } from './pages/MetadataPage';
import { PutioPage } from './pages/PutioPage';
import { ServedPage } from './pages/ServedPage';
import { Link, Route, Routes, useLocation } from 'react-router-dom';
import { LocalPage } from './pages/LocalPage';

async function copyText(text: string) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back for insecure HTTP origins (e.g. LAN IPs) where Clipboard API is restricted.
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export function App() {
  const { pathname } = useLocation();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const resetTimer = useRef<number | null>(null);
  const contentsUrl = `${window.location.origin}/contents.json`;

  useEffect(() => () => {
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
  }, []);

  async function copyContentsUrl() {
    const ok = await copyText(contentsUrl);
    setCopyState(ok ? 'copied' : 'error');
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopyState('idle'), 1800);
  }

  const sectionLink = (to: string, label: string, grouped = false) => {
    const active = to === '/' ? pathname === '/' || pathname.startsWith('/browse') : pathname === to || pathname.startsWith(`${to}/`);
    return <Link to={to} aria-current={active ? 'page' : undefined} className={`${grouped ? '' : 'rounded'} px-3 py-2 text-xs transition-colors ${active ? 'bg-[#3c3836] text-[#ebdbb2]' : 'text-[#928374] hover:bg-[#32302f] hover:text-[#bdae93]'}`}>{label}</Link>;
  };
  return <>
    <nav aria-label="Sections" className="mx-auto flex max-w-3xl flex-wrap items-center gap-2 px-5 pt-8 sm:px-8">
      {sectionLink('/', 'Local')}
      <div role="group" aria-label="put.io files" className="inline-flex overflow-hidden rounded border border-[#504945] bg-[#2e2c29] divide-x divide-[#504945]">
        {sectionLink('/put.io', 'put.io', true)}
        {sectionLink('/served', 'Served', true)}
      </div>
      {sectionLink('/metadata', 'Metadata')}
      {sectionLink('/catalog', 'Catalog')}
      <div className="ml-auto flex items-center gap-2">
        <button
          type="button"
          onClick={() => void copyContentsUrl()}
          title={`Copy ${contentsUrl}`}
          aria-label={`Copy ${contentsUrl}`}
          className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1.5 text-xs transition-colors ${copyState === 'copied' ? 'border-[#b8bb26]/60 bg-[#32302f] text-[#b8bb26]' : copyState === 'error' ? 'border-[#fb4934]/60 text-[#fb4934]' : 'border-[#504945] text-[#928374] hover:border-[#665c54] hover:bg-[#32302f] hover:text-[#ebdbb2]'}`}
        >
          {copyState === 'copied' ? (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
          ) : (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          )}
          <span>{copyState === 'copied' ? 'Copied' : copyState === 'error' ? 'Copy failed' : 'contents.json'}</span>
        </button>
        <form method="post" action="/logout">
          <button
            type="submit"
            className="rounded border border-[#504945] px-2.5 py-1.5 text-xs text-[#928374] transition-colors hover:border-[#665c54] hover:bg-[#32302f] hover:text-[#ebdbb2]"
          >
            Sign out
          </button>
        </form>
      </div>
    </nav>
    <Routes>
      <Route path="/catalog" element={<CatalogPage />} />
      <Route path="/put.io/*" element={<PutioPage />} />
      <Route path="/metadata" element={<MetadataPage />} />
      <Route path="/served" element={<ServedPage />} />
      <Route path="*" element={<LocalPage />} />
    </Routes>
  </>;
}

