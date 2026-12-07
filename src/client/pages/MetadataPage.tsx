import { useLibraryResource } from '../useLibraryResource';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { ComicMetadata, MetadataOverride, SeriesMetadata } from '../../shared/metadata';
import { adminFetch } from '../adminFetch';

type Comic = { id: string; name: string; folder: string; displayName: string; metadata: ComicMetadata };
const button = 'rounded border border-[#504945] px-3 py-2 text-xs hover:bg-[#3c3836] disabled:opacity-40';
const input = 'w-full rounded border border-[#504945] bg-[#32302f] px-3 py-2 text-sm outline-none focus:border-[#b8bb26]';
async function api(body?: unknown) {
  const response = await adminFetch('/api/metadata', body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Metadata request failed');
  return data;
}
export function MetadataPage() {
  const [params] = useSearchParams();
  const [filter, setFilter] = useState(params.get('q') || '');
  const resource = useLibraryResource<{ files: Comic[] }>('/api/metadata');
  const files = resource.data?.files ?? [];
  const automatic = resource.status?.automatic;
  const loading = resource.loading;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<Comic[]>([]);
  const [error, setError] = useState('');
  function load() { setError(''); setSelected(new Set()); resource.refresh(); }
  async function autoTag() {
    setError('');
    try { await api({ action: 'auto' }); resource.refresh(); }
    catch (error) { setError((error as Error).message); }
  }
  const shown = files.filter(file => `${file.name} ${file.folder} ${file.displayName}`.toLowerCase().includes(filter.toLowerCase()));
  return <main className="mx-auto max-w-3xl px-5 pb-10 pt-6 sm:px-8">
    <div className="mb-5 flex flex-wrap gap-3">
      <input aria-label="Filter comics by title or folder" placeholder="Filter by title or folder…" className={`${input} flex-1`} value={filter} onChange={e => setFilter(e.target.value)} />
      <button className={button} disabled={loading || !selected.size} onClick={() => setEditing(files.filter(file => selected.has(file.id)))}>Edit metadata{selected.size ? ` (${selected.size})` : ''}</button>
      <button className={button} disabled={loading || automatic?.running} onClick={() => void autoTag()}>{automatic?.running ? 'Matching…' : 'Auto-tag unmatched'}</button>
      <button className={button} disabled={loading} onClick={() => void load()}>Refresh</button>
    </div>
    {automatic?.running && <p role="status" className="mb-4 text-xs text-[#b8bb26]">{automatic.phase === 'volumes' ? 'Fetching volume covers and editions…' : `Matching ${automatic.processed}/${automatic.total} series${automatic.current ? ` · ${automatic.current}` : ''}`}</p>}
    {!automatic?.running && automatic?.error && <p role="status" className="mb-4 text-xs text-[#d79921]">{automatic.error}</p>}
    {(error || resource.error) && <p role="alert" className="mb-4 text-sm text-[#fb4934]">{error || resource.error}</p>}
    <label className="mb-4 flex items-center gap-2 text-xs text-[#928374]"><input type="checkbox" className="accent-[#b8bb26]" disabled={!shown.length || loading} checked={!!shown.length && shown.slice(0, 1000).every(file => selected.has(file.id))} onChange={e => setSelected(e.target.checked ? new Set(shown.slice(0, 1000).map(file => file.id)) : new Set())} />Select shown ({shown.length}{shown.length > 1000 ? ', up to 1,000' : ''})</label>
    <section className="overflow-hidden rounded border border-[#504945] bg-[#32302f]">
      {loading ? <p role="status" className="p-4 text-sm text-[#928374]">Loading…</p> : shown.length ? shown.map(file => <div key={file.id} className="flex items-center gap-3 border-b border-[#3c3836] p-4 last:border-0">
        <input type="checkbox" className="accent-[#b8bb26]" aria-label={`Select ${file.name}`} checked={selected.has(file.id)} disabled={!selected.has(file.id) && selected.size >= 1000} onChange={e => { const checked = e.target.checked; setSelected(previous => { const next = new Set(previous); if (checked) next.add(file.id); else next.delete(file.id); return next; }); }} />
        {file.metadata.series?.cover && <img src={file.metadata.series.cover} alt="" loading="lazy" className="h-16 w-11 rounded object-cover" />}
        <div className="min-w-0 flex-1"><p className="break-words text-sm">{file.displayName}</p><p className="mt-1 break-all text-xs text-[#928374]">{file.folder || 'Local'} / {file.name}</p><p className="mt-1 text-xs text-[#a89984]">{file.metadata.autoMatch?.status === 'matched' ? 'Auto-matched · AniList' : file.metadata.series ? 'AniList' : file.metadata.autoMatch?.status === 'review' ? 'Needs review' : file.metadata.autoMatch?.status === 'no-match' ? 'No match · using fallback' : file.metadata.autoMatch?.status === 'error' ? 'Lookup pending retry' : file.metadata.source === 'manual' ? 'Manual title' : 'Inferred'}{file.metadata.series?.genres.length ? ` · ${file.metadata.series.genres.join(', ')}` : ''}</p></div>
        <button className="text-xs text-[#928374] hover:text-[#ebdbb2]" onClick={() => setEditing([file])}>Edit</button>
      </div>) : <p className="p-4 text-sm text-[#928374]">No comics found.</p>}
    </section>
    {!!editing.length && <MetadataDialog files={editing} close={() => setEditing([])} saved={() => { setEditing([]); void load(); }} />}
  </main>;
}
function MetadataDialog({ files, close, saved }: { files: Comic[]; close: () => void; saved: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const first = files[0].metadata;
  const common = files.every(file => file.metadata.series?.id === first.series?.id) ? first.series : null;
  const [chosen, setChosen] = useState<SeriesMetadata | null>(common);
  const [seriesId, setSeriesId] = useState<number | null | undefined>(undefined);
  const [query, setQuery] = useState(first.autoMatch?.query || first.title);
  const [results, setResults] = useState<SeriesMetadata[] | null>(null);
  const [values, setValues] = useState<Record<string, string>>(files.length === 1 ? { ...first.overrides, tags: (first.overrides.tags ?? []).join(', ') } : {});
  const [changed, setChanged] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reset, setReset] = useState(false);
  useEffect(() => { dialog.current?.showModal(); searchInput.current?.focus(); }, []);
  async function search(refresh = false, candidate?: number) {
    setBusy(true); setError('');
    try {
      const data = await api({ action: 'search', query: candidate ? String(candidate) : refresh && chosen ? String(chosen.id) : query, refresh });
      setResults(data.results);
      if (refresh && data.results[0]) setChosen(data.results[0]);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  async function save() {
    setBusy(true); setError('');
    const overrides: MetadataOverride = {};
    for (const key of changed) {
      if (key === 'tags') overrides.tags = (values.tags || '').split(',').map(tag => tag.trim()).filter(Boolean);
      else overrides[key as Exclude<keyof MetadataOverride, 'tags'>] = values[key] || '';
    }
    try { await api({ action: 'save', ids: files.map(file => file.id), seriesId: reset && seriesId === null ? undefined : seriesId, overrides: reset ? {} : overrides, reset }); saved(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} aria-labelledby="metadata-title" onCancel={e => { if (busy) e.preventDefault(); else close(); }} onClose={close} className="fixed inset-0 m-auto max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-lg border border-[#504945] bg-[#282828] p-5 text-[#ebdbb2] shadow-2xl backdrop:bg-black/60">
    <h2 id="metadata-title" className="mb-5 text-sm">Metadata · {files.length === 1 ? files[0].name : `${files.length} comics`}</h2>
    <form onSubmit={e => { e.preventDefault(); void search(); }} className="flex gap-2">
      <input ref={searchInput} aria-label="AniList title or ID" className={input} value={query} onChange={e => setQuery(e.target.value)} placeholder="Title or AniList ID" disabled={busy} />
      <button className={button} disabled={busy || !query.trim()}>Search</button>
    </form>
    {!chosen && !!first.autoMatch?.candidates.length && <div className="mt-3 flex flex-wrap gap-2">{first.autoMatch.candidates.map(candidate => <button key={candidate.id} disabled={busy} className={button} onClick={() => void search(false, candidate.id)}>{candidate.title}</button>)}</div>}
    {results && <div className="my-4 max-h-64 space-y-2 overflow-y-auto" aria-label="AniList matches">{results.length ? results.map(result => <button key={result.id} disabled={busy} aria-pressed={chosen?.id === result.id} onClick={() => { setChosen(result); setSeriesId(result.id); }} className={`flex w-full items-center gap-3 rounded border p-2 text-left ${chosen?.id === result.id ? 'border-[#b8bb26]' : 'border-[#504945] hover:bg-[#32302f]'}`}>
      {result.cover && <img src={result.cover} alt="" className="h-16 w-11 rounded object-cover" />}<span className="text-sm">{result.title.english || result.title.romaji || result.title.native}<span className="mt-1 block text-xs text-[#928374]">{result.title.romaji} · {result.startDate || 'Date unknown'} · {result.format} · #{result.id}{result.adult ? ' · Adult' : ''}</span></span>
    </button>) : <p className="text-xs text-[#928374]">No match. Keep the folder title or add a manual title below.</p>}</div>}
    {chosen && <div className="my-4 rounded border border-[#504945] p-3 text-xs">
      <div className="flex items-center justify-between gap-2"><a href={chosen.url} target="_blank" rel="noreferrer" className="text-[#b8bb26]">{chosen.title.english || chosen.title.romaji || chosen.title.native} ↗</a><button className={button} disabled={busy} onClick={() => void search(true)}>Refresh AniList</button></div>
      <p className="mt-2 text-[#bdae93]">{[chosen.status, chosen.volumes && `${chosen.volumes} volumes`, chosen.chapters && `${chosen.chapters} chapters`, ...chosen.genres].filter(Boolean).join(' · ')}</p>
      <p className="mt-2 max-h-28 overflow-y-auto whitespace-pre-line leading-relaxed text-[#928374]">{chosen.description}</p>
      <p className="mt-2 text-[#928374]">{chosen.staff.map(person => `${person.name} (${person.role})`).join(' · ')}</p>
      <button className="mt-3 text-[#fb4934]" disabled={busy} onClick={() => { setChosen(null); setSeriesId(null); }}>Remove AniList match</button>
    </div>}
    {!chosen && files.some(file => file.metadata.series) && <button disabled={busy} className={`${button} mt-3`} onClick={() => { setChosen(null); setSeriesId(null); }}>Remove matches from selection</button>}
    <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <div className="my-5 grid grid-cols-2 gap-3">
        {(files.length === 1 ? ['title', 'tags', 'volume', 'chapter', 'part', 'year', 'language', 'edition'] : ['title', 'tags']).map(key => <label key={key} className={`${['title', 'tags'].includes(key) ? 'col-span-2' : ''} text-xs capitalize text-[#bdae93]`}>{key === 'title' ? 'Title override' : key === 'tags' ? 'Custom tags (comma separated)' : key}<input disabled={busy || reset} className={`${input} mt-1 normal-case`} value={values[key] || ''} placeholder={files.length > 1 ? 'Leave unchanged' : key === 'title' ? first.title : first.inferred[key as keyof typeof first.inferred] || 'Unknown'} onChange={e => { setValues(previous => ({ ...previous, [key]: e.target.value })); setChanged(previous => new Set([...previous, key])); }} /></label>)}
      </div>
      <label className="flex items-center gap-2 text-xs text-[#928374]"><input type="checkbox" disabled={busy} checked={reset} onChange={e => setReset(e.target.checked)} />Clear overrides and return to automatic matching (unless choosing a match above)</label>
      {error && <p role="alert" className="mt-4 text-xs text-[#fb4934]">{error}</p>}
      <div className="mt-5 flex justify-end gap-2"><button type="button" className={button} disabled={busy} onClick={close}>Cancel</button><button className="rounded bg-[#b8bb26] px-4 py-2 text-xs text-[#282828] disabled:opacity-40" disabled={busy}>{busy ? 'Working…' : 'Save'}</button></div>
    </form>
  </dialog>;
}
