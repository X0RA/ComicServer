import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { adminFetch } from '../adminFetch';

type Entry = { id: number; name: string; parentId: number | null; type: 'file' | 'directory'; size: number };
type Listing = { files: Entry[]; parent: Entry | null; breadcrumbs: { id: number; name: string }[]; cursor: string | null; total: number | null };
const folderUrl = (id: number) => id === 0 ? '/put.io' : `/put.io/${id}`;
function sizeLabel(size: number) {
  if (!size) return '0 B';
  const unit = Math.min(4, Math.floor(Math.log(size) / Math.log(1024)));
  return `${(size / 1024 ** unit).toFixed(unit ? 1 : 0)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
}

function RemoteBrowser({ folderId }: { folderId: string }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [served, setServed] = useState<Set<number>>(new Set());
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const buttonClass = 'rounded border border-[#504945] px-3 py-2 text-xs text-[#bdae93] hover:bg-[#3c3836] disabled:opacity-40';
  async function fetchPage(signal: AbortSignal, cursor?: string): Promise<Listing> {
    const query = new URLSearchParams({ parent_id: folderId });
    if (cursor) query.set('cursor', cursor);
    const response = await adminFetch(`/api/putio/files?${query}`, { signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? 'Could not load files');
    return data;
  }
  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    setLoading(true); setError(''); setListing(null); setSelected(new Set());
    void Promise.all([
      fetchPage(abort.signal),
      adminFetch('/api/served', { signal: abort.signal }).then(async response => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error ?? 'Could not load served files');
        return data.files as { id: number }[];
      }),
    ]).then(([page, files]) => { setListing(page); setServed(new Set(files.map(file => file.id))); }).catch(error => {
      if (!abort.signal.aborted) setError(error.message);
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [folderId, revision]);
  async function loadMore() {
    if (!listing?.cursor || more || !controller.current) return;
    const signal = controller.current.signal;
    setMore(true); setError('');
    try {
      const next = await fetchPage(signal, listing.cursor);
      setListing(previous => previous && ({ ...previous, cursor: next.cursor, files: [...new Map([...previous.files, ...next.files].map(file => [file.id, file])).values()] }));
    } catch (error) { if (!signal.aborted) setError(error instanceof Error ? error.message : 'Could not load more files'); }
    finally { if (!signal.aborted) setMore(false); }
  }
  async function serveSelected() {
    if (saving || !selected.size) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const response = await adminFetch('/api/served', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [...selected] }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not serve selected files');
      setServed(new Set(data.files.map((file: { id: number }) => file.id)));
      setNotice(`${selected.size} ${selected.size === 1 ? 'file added' : 'files added'} to the catalog.`);
      setSelected(new Set());
    } catch (error) { setError(error instanceof Error ? error.message : 'Could not serve files'); }
    finally { setSaving(false); }
  }
  const crumbs = (listing?.breadcrumbs ?? []).filter(crumb => crumb.id !== 0 && crumb.id !== Number(folderId));
  const files = [...(listing?.files ?? [])].sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return <main className="mx-auto max-w-3xl px-5 pb-10 pt-6 sm:px-8">
    <header className="mb-5 flex items-start justify-between gap-4 border-b border-[#504945] pb-4">
      <nav aria-label="put.io folder" className="flex min-w-0 flex-wrap gap-2 text-sm text-[#bdae93]">
        <Link to="/put.io" className="hover:text-[#ebdbb2]">put.io</Link>
        {crumbs.map(crumb => <span key={crumb.id} className="flex gap-2"><span className="text-[#665c54]">/</span><Link className="break-all hover:text-[#ebdbb2]" to={folderUrl(crumb.id)}>{crumb.name}</Link></span>)}
        {folderId !== '0' && <><span className="text-[#665c54]">/</span><span aria-current="page" className="break-all">{listing?.parent?.name ?? '…'}</span></>}
      </nav>
      <span className="shrink-0 text-xs tabular-nums text-[#928374]">{listing ? `${files.length}${listing.total !== null && listing.total > files.length ? ` / ${listing.total}` : ''} items` : '—'}</span>
    </header>
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <button disabled={loading || saving || !selected.size} onClick={() => void serveSelected()} className={buttonClass}>{saving ? 'Adding…' : `Serve selected${selected.size ? ` (${selected.size})` : ''}`}</button>
        <Link to="/served" className="text-xs text-[#928374] hover:text-[#ebdbb2]">Manage served</Link>
      </div>
      <button onClick={() => { setRevision(value => value + 1); setNotice(''); }} disabled={loading || more || saving} className={buttonClass}>Refresh</button>
    </div>
    {notice && <p role="status" className="mb-4 text-xs text-[#b8bb26]">{notice}</p>}
    {!loading && files.some(file => file.type === 'file' && /\.cbz$/i.test(file.name) && !served.has(file.id)) && <label className="mb-3 flex items-center gap-2 text-xs text-[#928374]">
      <input type="checkbox" disabled={saving} checked={files.filter(file => file.type === 'file' && /\.cbz$/i.test(file.name) && !served.has(file.id)).slice(0, 100).every(file => selected.has(file.id))} onChange={event => setSelected(event.target.checked ? new Set(files.filter(file => file.type === 'file' && /\.cbz$/i.test(file.name) && !served.has(file.id)).slice(0, 100).map(file => file.id)) : new Set())} />
      Select shown CBZ files (up to 100)
    </label>}
    {error && <p role="alert" className="mb-4 text-sm text-[#fb4934]">{error}</p>}
    <section aria-label="put.io files" aria-busy={loading || more} className="overflow-hidden rounded border border-[#504945] bg-[#32302f] text-sm">
      {folderId !== '0' && <Link to={folderUrl(listing?.parent?.parentId ?? 0)} className="flex gap-3 border-b border-[#3c3836] px-4 py-3 text-[#928374] hover:bg-[#3c3836]"><span>↑</span><span>..</span></Link>}
      {loading ? <p role="status" className="px-4 py-6 text-xs text-[#928374]">Loading…</p> : files.length ? files.map(file => {
        const content = <><span className={file.type === 'directory' ? 'text-[#d79921]' : 'text-[#83a598]'}>{file.type === 'directory' ? '▸' : '·'}</span><span className="min-w-0 flex-1 break-all">{file.name}</span><span className="shrink-0 text-xs tabular-nums text-[#928374]">{file.type === 'directory' ? '/' : sizeLabel(file.size)}</span>{file.type === 'file' && <span aria-hidden="true" className="text-[#928374]">↗</span>}</>;
        const className = 'flex min-w-0 flex-1 items-center gap-3 px-4 py-3 hover:bg-[#3c3836]';
        return <div key={file.id} className="flex items-center border-b border-[#3c3836] last:border-0">
          {file.type === 'file' && /\.cbz$/i.test(file.name) ? <input type="checkbox" aria-label={`Select ${file.name}`} className="ml-4 accent-[#b8bb26]" checked={served.has(file.id) || selected.has(file.id)} disabled={saving || served.has(file.id) || (!selected.has(file.id) && selected.size >= 100)} onChange={event => { const checked = event.target.checked; setSelected(previous => { const next = new Set(previous); if (checked) next.add(file.id); else next.delete(file.id); return next; }); }} /> : <span className="ml-4 w-3" />}
          {file.type === 'directory' ? <Link to={folderUrl(file.id)} className={className}>{content}</Link> : <a href={`https://app.put.io/files/${file.id}`} target="_blank" rel="noopener noreferrer" aria-label={`Open ${file.name} on put.io (new tab)`} className={className}>{content}</a>}
          {served.has(file.id) && <Link to="/served" className="pr-4 text-xs text-[#b8bb26]">Served</Link>}
        </div>;
      }) : !error && <p className="px-4 py-6 text-xs text-[#928374]">Empty folder</p>}
    </section>
    {listing?.cursor && <div className="mt-4 flex justify-center"><button onClick={() => void loadMore()} disabled={more} className={buttonClass}>{more ? 'Loading…' : 'Load more'}</button></div>}
  </main>;
}

export function PutioPage() {
  const { pathname } = useLocation();
  const folderId = pathname.replace(/^\/put\.io\/?/, '').replace(/\/$/, '') || '0';
  return <RemoteBrowser key={folderId} folderId={folderId} />;
}
