import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { adminFetch } from '../adminFetch';

type Progress = { type: 'progress' | 'done'; filename: string; downloaded: number; total: number | null };
const bytes = (value: number) => value < 1024 ? `${value} B` : value < 1024 ** 2 ? `${(value / 1024).toFixed(1)} KB` : value < 1024 ** 3 ? `${(value / 1024 ** 2).toFixed(1)} MB` : `${(value / 1024 ** 3).toFixed(2)} GB`;

type Entry = { name: string; path: string; type: 'directory' | 'file'; size?: number };
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
function decodeFolder(pathname: string): { folder: string[]; valid: boolean } {
  try {
    return { folder: pathname.replace(/^\/browse\/?/, '').split('/').filter(Boolean).map(decodeURIComponent), valid: true };
  } catch {
    return { folder: [], valid: false };
  }
}

export function LocalPage() {
  const { pathname } = useLocation();
  const { folder, valid: validPath } = decodeFolder(pathname);
  const path = pathname === '/' ? '' : folder.join('/');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [status, setStatus] = useState('Loading…');
  const [revision, setRevision] = useState(0);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tool, setTool] = useState<'folder' | 'download' | 'split' | 'delete' | 'rename' | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (tool) {
      dialog.current?.showModal();
      if (tool === 'delete') dialog.current?.querySelector<HTMLButtonElement>('[data-cancel]')?.focus();
    }
    else dialog.current?.close();
  }, [tool]);
  const [newFolder, setNewFolder] = useState('');
  const [url, setUrl] = useState('');
  const [filename, setFilename] = useState('');
  const [deleteEntry, setDeleteEntry] = useState<Entry | null>(null);
  const [renaming, setRenaming] = useState<Entry | null>(null);
  const [splitEntry, setSplitEntry] = useState<Entry | null>(null);
  const [splitMode, setSplitMode] = useState<'size' | 'parts'>('size');
  const [splitValue, setSplitValue] = useState('600');
  const [newName, setNewName] = useState('');
  const inputClass = 'min-w-0 rounded border border-[#504945] bg-[#282828] px-3 py-2 text-sm placeholder:text-[#928374] focus:border-[#d79921] focus:outline-none';
  const buttonClass = 'shrink-0 rounded border border-[#504945] px-3 py-2 text-sm text-[#bdae93] hover:bg-[#3c3836] disabled:opacity-40';
  async function manage(action: string, target: string, extra: Record<string, unknown> = {}) {
    setBusy(true);
    setError('');
    setProgress(null);
    setDownloading(action === 'download');
    try {
      const response = await adminFetch('/api/manage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, path: target, ...extra }) });
      if (action === 'download' && response.ok) {
        if (!response.body) throw new Error('No download progress received');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        let completed = false;
        try {
          while (true) {
            const { value, done } = await reader.read();
            pending += decoder.decode(value, { stream: !done });
            let end;
            while ((end = pending.indexOf('\n')) !== -1) {
              const event = JSON.parse(pending.slice(0, end));
              pending = pending.slice(end + 1);
              if (event.type === 'error') throw new Error(event.error);
              setProgress(event);
              if (event.type === 'done') completed = true;
            }
            if (done) break;
          }
        } finally { await reader.cancel(); reader.releaseLock(); }
        if (!completed) throw new Error('Download connection interrupted');
      } else {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
      }
      setRevision(value => value + 1);
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Operation failed');
      return false;
    } finally { setBusy(false); setDownloading(false); }
  }
  useEffect(() => { setRenaming(null); setTool(null); setError(''); }, [path]);
  useEffect(() => {
    if (!validPath) { setEntries([]); setStatus('Folder not found'); return; }
    const controller = new AbortController();
    setStatus('Loading…');
    adminFetch(`/api/files/${encodePath(path)}`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error(response.status === 404 ? 'Folder not found' : 'Failed to load files');
      setEntries(await response.json());
      setStatus('');
    }).catch(error => { if (error.name !== 'AbortError') setStatus(error.message); });
    return () => controller.abort();
  }, [path, revision, validPath]);
  return <main className="mx-auto max-w-3xl px-5 pb-10 pt-6 sm:px-8">
    <header className="mb-5 flex items-start justify-between gap-4 border-b border-[#504945] pb-4">
      <nav aria-label="Folder" className="flex min-w-0 flex-wrap gap-2 text-sm text-[#bdae93]">
        <Link to="/" className="hover:text-[#ebdbb2]">public</Link>
        {path && folder.map((name, i) => <span key={i} className="flex gap-2"><span className="text-[#665c54]">/</span><Link to={`/browse/${encodePath(folder.slice(0, i + 1).join('/'))}`} className="break-all hover:text-[#ebdbb2]">{name}</Link></span>)}
      </nav>
      <span className="shrink-0 text-xs tabular-nums text-[#928374]">{status ? '—' : `${entries.length} items`}</span>
    </header>
    <div role="toolbar" aria-label="File tools" className="mb-5 flex gap-2">
      <button disabled={busy || !!status} className={`${buttonClass} inline-flex items-center gap-2`} onClick={() => { setError(''); setNewFolder(''); setTool('folder'); }}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z"/><path d="M12 10v7m-3-3.5h6"/></svg>
        New folder
      </button>
      <button disabled={busy || !!status} className={`${buttonClass} inline-flex items-center gap-2`} onClick={() => { setError(''); setUrl(''); setFilename(''); setTool('download'); }}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/></svg>
        Download
      </button>
    </div>
    <dialog ref={dialog} aria-labelledby="tool-title" aria-describedby={tool === 'delete' ? 'delete-description' : undefined} onCancel={event => { if (busy) event.preventDefault(); else setTool(null); }} onClose={() => setTool(null)} className="fixed inset-0 m-auto w-[calc(100%-2.5rem)] max-w-md rounded-lg border border-[#504945] bg-[#282828] p-0 text-[#ebdbb2] shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm">
      <form onSubmit={async event => {
        event.preventDefault();
        if (busy) return;
        if (tool === 'delete' && deleteEntry) {
          if (await manage('delete', deleteEntry.path)) { setTool(null); setDeleteEntry(null); }
        } else if (tool === 'rename' && renaming) {
          if (await manage('rename', renaming.path, { name: newName })) { setTool(null); setRenaming(null); }
        } else if (tool === 'split' && splitEntry) {
          if (await manage('split', splitEntry.path, { options: { mode: splitMode, value: Number(splitValue) } })) setTool(null);
        } else if (tool === 'folder') {
          if (await manage('mkdir', path, { name: newFolder })) { setTool(null); setNewFolder(''); }
        } else if (tool === 'download') {
          setTool(null);
          if (await manage('download', path, { name: filename, url })) { setUrl(''); setFilename(''); }
        }
      }}>
        <div className="flex items-center justify-between border-b border-[#3c3836] px-5 py-4">
          <h2 id="tool-title" className="text-sm font-medium">{tool === 'delete' ? `Delete ${deleteEntry?.type === 'directory' ? 'folder' : 'file'}?` : tool === 'rename' ? 'Rename file' : tool === 'folder' ? 'New folder' : tool === 'split' ? 'Split CBZ' : 'Download'}</h2>
          <button type="button" aria-label="Close dialog" disabled={busy} onClick={() => setTool(null)} className="px-1 text-xl leading-none text-[#928374] hover:text-[#ebdbb2] disabled:opacity-40">×</button>
        </div>
        <fieldset disabled={busy} className="space-y-4 p-5">
          {tool === 'delete' ? <div id="delete-description" className="space-y-3">
            <p className="break-all text-sm text-[#ebdbb2]">{deleteEntry?.name}</p>
            <p className="text-xs leading-relaxed text-[#928374]">{deleteEntry?.type === 'directory' ? 'This folder and everything inside it will be permanently deleted.' : 'This file will be permanently deleted.'} This cannot be undone.</p>
          </div> : tool === 'rename' ? <label className="block space-y-2 text-xs text-[#bdae93]">
            <span>Filename</span>
            <input autoFocus required value={newName} onChange={e => setNewName(e.target.value)} className={`${inputClass} block w-full`} />
          </label> : tool === 'split' ? <>
            <p className="break-all text-sm text-[#bdae93]">{splitEntry?.name}</p>
            <div className="flex gap-4 text-sm text-[#bdae93]">
              <label className="flex items-center gap-2"><input type="radio" name="split-mode" checked={splitMode === 'size'} onChange={() => { setSplitMode('size'); setSplitValue('600'); }} />Target size</label>
              <label className="flex items-center gap-2"><input type="radio" name="split-mode" checked={splitMode === 'parts'} onChange={() => { setSplitMode('parts'); setSplitValue('4'); }} />Part count</label>
            </div>
            <label className="block space-y-2 text-xs text-[#bdae93]">
              <span>{splitMode === 'size' ? 'Size per part (MB)' : 'Number of parts'}</span>
              <input autoFocus type="number" required min={splitMode === 'size' ? '0.01' : '2'} step={splitMode === 'size' ? 'any' : '1'} value={splitValue} onChange={e => setSplitValue(e.target.value)} className={`${inputClass} block w-full`} />
            </label>
            <p className="text-xs leading-relaxed text-[#928374]">Parts are saved in the same folder. The original is deleted after all parts are written and verified. Pages stay whole.</p>
            {busy && <p role="status" className="text-xs text-[#d79921]">Splitting and verifying…</p>}
          </> : tool === 'folder' ? <label className="block space-y-2 text-xs text-[#bdae93]">
            <span>Folder name</span>
            <input autoFocus required value={newFolder} onChange={e => setNewFolder(e.target.value)} className={`${inputClass} block w-full`} />
          </label> : <>
            <label className="block space-y-2 text-xs text-[#bdae93]">
              <span>URL</span>
              <input autoFocus type="url" placeholder="https://…" required value={url} onChange={e => setUrl(e.target.value)} className={`${inputClass} block w-full`} />
            </label>
            <label className="block space-y-2 text-xs text-[#bdae93]">
              <span>Filename <span className="text-[#928374]">(optional)</span></span>
              <input placeholder="Automatic" value={filename} onChange={e => setFilename(e.target.value)} className={`${inputClass} block w-full`} />
            </label>
          </>}
          {error && <p role="alert" className="text-xs text-[#fb4934]">{error}</p>}
        </fieldset>
        <div className="flex justify-end gap-2 border-t border-[#3c3836] px-5 py-4">
          <button data-cancel type="button" disabled={busy} className={buttonClass} onClick={() => setTool(null)}>Cancel</button>
          <button disabled={busy} className={`rounded px-4 py-2 text-sm text-[#282828] disabled:opacity-40 ${tool === 'delete' ? 'bg-[#fb4934] hover:bg-[#cc241d]' : 'bg-[#b8bb26] hover:bg-[#98971a]'}`}>{busy ? 'Working…' : tool === 'delete' ? 'Delete' : tool === 'rename' ? 'Rename' : tool === 'folder' ? 'Create folder' : tool === 'split' ? 'Split & replace original' : 'Download'}</button>
        </div>
      </form>
    </dialog>
    {progress && <div className="mb-4 space-y-2" role="status">
      <div className="flex justify-between gap-3 text-xs text-[#bdae93]">
        <span className="truncate">{progress.filename}</span>
        <span className="shrink-0 tabular-nums">{progress.type === 'done' ? 'Complete · ' : ''}{bytes(progress.downloaded)}{progress.total ? ` / ${bytes(progress.total)} · ${progress.type === 'done' ? 100 : Math.min(99, Math.floor(progress.downloaded / progress.total * 100))}%` : ''}</span>
      </div>
      <progress aria-label="Download progress" max={progress.total ?? 1} value={progress.type === 'done' ? progress.total ?? 1 : progress.total ? Math.min(progress.downloaded, progress.total * .99) : undefined} className="download-progress block h-1.5 w-full overflow-hidden rounded bg-[#3c3836]" />
    </div>}
    {busy && !progress && <p role="status" className="mb-4 text-xs text-[#d79921]">{downloading ? 'Connecting…' : 'Working…'}</p>}
    {error && !tool && <p role="alert" className="mb-4 text-sm text-[#fb4934]">{error}</p>}
    <section aria-label="Files" className="overflow-hidden rounded border border-[#504945] bg-[#32302f] text-sm">
      {path && <Link to={folder.length > 1 ? `/browse/${encodePath(folder.slice(0, -1).join('/'))}` : '/'} className="flex gap-3 border-b border-[#3c3836] px-4 py-3 text-[#928374] hover:bg-[#3c3836]"><span>↑</span><span>..</span></Link>}
      {status ? <p role="status" className="px-4 py-3 text-[#928374]">{status}</p> : entries.length ? entries.map(entry => {
        const content = <><span className={entry.type === 'directory' ? 'text-[#d79921]' : 'text-[#83a598]'}>{entry.type === 'directory' ? '▸' : '·'}</span><span className="min-w-0 flex-1 break-all">{entry.name}</span>{entry.type === 'directory' ? <span className="text-[#928374]">/</span> : entry.size != null && <span className="shrink-0 text-xs tabular-nums text-[#928374]">{bytes(entry.size)}</span>}</>;
        const className = 'flex min-w-0 flex-1 items-center gap-3 px-4 py-3 hover:bg-[#3c3836]';
        return <div key={entry.path} className="flex items-center border-b border-[#3c3836] last:border-0">
          {entry.type === 'directory' ? <Link to={`/browse/${encodePath(entry.path)}`} className={className}>{content}</Link> : <a href={`/files/${encodePath(entry.path)}`} className={className}>{content}</a>}
          <div className="flex shrink-0 gap-3 pr-4 text-xs">
            {(entry.type === 'directory' || /\.cbz$/i.test(entry.name)) && <Link className="text-[#928374] hover:text-[#b8bb26]" to={`/metadata?q=${encodeURIComponent(entry.name)}`}>Metadata</Link>}
            {entry.type === 'file' && /\.cbz$/i.test(entry.name) && <button disabled={busy} className="text-[#928374] hover:text-[#d79921] disabled:opacity-40" aria-label={`Split ${entry.name}`} onClick={() => { setError(''); setSplitEntry(entry); setSplitMode('size'); setSplitValue('600'); setTool('split'); }}>Split</button>}
            {entry.type === 'file' && <button disabled={busy} className="text-[#928374] hover:text-[#ebdbb2] disabled:opacity-40" aria-label={`Rename ${entry.name}`} onClick={() => { setError(''); setRenaming(entry); setNewName(entry.name); setTool('rename'); }}>Rename</button>}
            <button disabled={busy} className="text-[#928374] hover:text-[#fb4934] disabled:opacity-40" aria-label={`Delete ${entry.name}`} onClick={() => { setError(''); setDeleteEntry(entry); setTool('delete'); }}>Delete</button>
          </div>
        </div>;
      }) : <p className="px-4 py-3 text-[#928374]">Empty</p>}
    </section>
  </main>;
}
