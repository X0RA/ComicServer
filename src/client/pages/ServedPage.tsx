import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { adminFetch } from '../adminFetch';

type ServedFile = { id: number; name: string; size: number; folders: { id: number; name: string }[] };
export function ServedPage() {
  const [files, setFiles] = useState<ServedFile[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [removing, setRemoving] = useState<number[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const buttonClass = 'rounded border border-[#504945] px-3 py-2 text-xs text-[#bdae93] hover:bg-[#3c3836] disabled:opacity-40';
  useEffect(() => {
    if (removing.length) { dialog.current?.showModal(); cancelButton.current?.focus(); }
    else dialog.current?.close();
  }, [removing]);
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true); setError('');
    adminFetch('/api/served', { signal: abort.signal }).then(async response => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not load served files');
      setFiles(data.files); setSelected(new Set());
    }).catch(error => { if (!abort.signal.aborted) setError(error.message); })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [revision]);
  async function stopServing() {
    if (busy || !removing.length) return;
    setBusy(true); setError('');
    try {
      const response = await adminFetch('/api/served', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: removing }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not stop serving');
      setFiles(data.files); setSelected(new Set()); setRemoving([]);
    } catch (error) { setError(error instanceof Error ? error.message : 'Could not stop serving'); }
    finally { setBusy(false); }
  }
  return <main className="mx-auto max-w-3xl px-5 pb-10 pt-6 sm:px-8">
    <header className="mb-5 flex items-center justify-between border-b border-[#504945] pb-4">
      <h1 className="text-sm text-[#bdae93]">Served / put.io</h1><span className="text-xs text-[#928374]">{loading ? '—' : `${files.length} files`}</span>
    </header>
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <div className="flex gap-2"><Link to="/put.io" className={buttonClass}>Add files</Link><Link to="/metadata?q=put.io" className={buttonClass}>Metadata</Link><button disabled={!selected.size || busy || loading} onClick={() => { setError(''); setRemoving([...selected]); }} className={buttonClass}>Stop serving{selected.size ? ` (${selected.size})` : ''}</button></div>
      <button disabled={loading || busy} className={buttonClass} onClick={() => setRevision(value => value + 1)}>Refresh</button>
    </div>
    {error && !removing.length && <p role="alert" className="mb-4 text-sm text-[#fb4934]">{error}</p>}
    <section aria-label="Served put.io files" className="overflow-hidden rounded border border-[#504945] bg-[#32302f] text-sm">
      {loading ? <p role="status" className="px-4 py-6 text-xs text-[#928374]">Loading…</p> : files.length ? files.map(file => <div key={file.id} className="flex items-center gap-3 border-b border-[#3c3836] px-4 py-3 last:border-0">
        <input type="checkbox" className="accent-[#b8bb26]" aria-label={`Select ${file.name}`} checked={selected.has(file.id)} disabled={busy || (!selected.has(file.id) && selected.size >= 100)} onChange={event => { const checked = event.target.checked; setSelected(previous => { const next = new Set(previous); if (checked) next.add(file.id); else next.delete(file.id); return next; }); }} />
        <div className="min-w-0 flex-1"><a href={`/remote/${file.id}`} className="break-all hover:text-[#b8bb26]">{file.name}</a><p className="mt-1 break-all text-xs text-[#928374]">{['put.io', ...file.folders.map(folder => folder.name)].join(' / ')} · {(file.size / 1024 ** 2).toFixed(1)} MB</p></div>
        <button disabled={busy} className="shrink-0 text-xs text-[#928374] hover:text-[#fb4934]" aria-label={`Stop serving ${file.name}`} onClick={() => { setError(''); setRemoving([file.id]); }}>Stop serving</button>
      </div>) : !error && <p className="px-4 py-6 text-xs text-[#928374]">No put.io files selected.</p>}
    </section>
    <dialog ref={dialog} aria-labelledby="stop-title" aria-describedby="stop-description" onCancel={event => { if (busy) event.preventDefault(); else setRemoving([]); }} onClose={() => setRemoving([])} className="fixed inset-0 m-auto w-[calc(100%-2.5rem)] max-w-md rounded-lg border border-[#504945] bg-[#282828] p-0 text-[#ebdbb2] shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm">
      <form onSubmit={event => { event.preventDefault(); void stopServing(); }}>
        <h2 id="stop-title" className="border-b border-[#3c3836] px-5 py-4 text-sm">Stop serving {removing.length === 1 ? 'this file' : `${removing.length} files`}?</h2>
        <div className="space-y-3 p-5">
          {removing.length === 1 && <p className="break-all text-sm">{files.find(file => file.id === removing[0])?.name}</p>}
          <p id="stop-description" className="text-xs leading-relaxed text-[#928374]">This removes the files from your catalog and stops access through this server. The originals remain on put.io.</p>
          {error && <p role="alert" className="text-xs text-[#fb4934]">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-[#3c3836] px-5 py-4">
          <button ref={cancelButton} type="button" disabled={busy} className={buttonClass} onClick={() => setRemoving([])}>Cancel</button>
          <button disabled={busy} className="rounded bg-[#fb4934] px-3 py-2 text-xs text-[#282828] hover:bg-[#cc241d] disabled:opacity-40">{busy ? 'Stopping…' : 'Stop serving'}</button>
        </div>
      </form>
    </dialog>
  </main>;
}
