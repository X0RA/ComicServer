import { useLibraryResource } from '../useLibraryResource';
import { CoverImage } from '../components/CoverImage';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { CatalogFolder } from '../../shared/catalog';

import { groupComics, groupVolumeParts, type CatalogComic as Comic, type CatalogSeries, type CatalogVolumeGroup } from '../catalog-groups';
function comicsIn(folder: CatalogFolder, path: string[] = [], remote = false): Comic[] {
  return folder.children.flatMap(child => child.type === 'folder'
    ? comicsIn(child, [...path, child.name], remote || child.id === 'putio-root')
    : [{ ...child, folder: path.join(' / '), source: remote ? 'putio' as const : 'local' as const }]);
}
const control = 'rounded border border-[#504945] bg-[#282828] px-3 py-2 text-xs text-[#bdae93] outline-none focus:border-[#b8bb26]';
const readable = (value: string) => value.toLowerCase().replaceAll('_', ' ');
const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

export function CatalogPage() {
  const resource = useLibraryResource<CatalogFolder>('/contents.json');
  const files = resource.data ? comicsIn(resource.data) : [];
  const { loading, error, refreshKey: revision } = resource;
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('all');
  const search = query.trim().toLowerCase();
  const shown = files.filter(file => {
    if (source !== 'all' && file.source !== source) return false;
    const series = file.metadata?.series;
    return [file.name, file.displayName, file.folder, ...Object.values(series?.title ?? {}), ...(series?.synonyms ?? []), ...(series?.genres ?? []), ...(file.metadata?.tags ?? []), ...(series?.staff.map(person => person.name) ?? [])].join(' ').toLowerCase().includes(search);
  });
  const groups = groupComics(shown);
  return <main className="mx-auto max-w-3xl px-5 pb-10 pt-6 sm:px-8">
    <div className="mb-4 flex flex-wrap gap-2">
      <input className={`${control} min-w-40 flex-1`} aria-label="Search catalog" placeholder="Search titles, creators, tags…" value={query} onChange={event => setQuery(event.target.value)} />
      <select className={control} aria-label="File source" value={source} onChange={event => setSource(event.target.value)}><option value="all">All sources</option><option value="local">Local</option><option value="putio">put.io</option></select>
      <button className={`${control} hover:bg-[#3c3836] disabled:opacity-40`} disabled={loading} onClick={resource.refresh}>Refresh</button>
    </div>
    <p role="status" className="mb-5 text-xs text-[#928374]">{loading ? 'Loading…' : `${groups.length} series · ${shown.length} ${shown.length === 1 ? 'comic' : 'comics'}${shown.length !== files.length ? ` / ${files.length}` : ''}`}</p>
    {error && <p role="alert" className="mb-5 text-sm text-[#fb4934]">{error}</p>}
    <div className="space-y-4">{groups.map(group => <SeriesCard key={`${group.key}:${revision}`} group={group} />)}</div>
    {!loading && !error && !shown.length && <p className="rounded border border-[#504945] p-6 text-sm text-[#928374]">{files.length ? 'No matching comics.' : 'No comics are being served yet.'}</p>}
  </main>;
}
function SeriesCard({ group }: { group: CatalogSeries }) {
  const file = group.files[0];
  const meta = file.metadata;
  const series = meta?.series;
  const title = group.title;
  const tags = [...new Set(group.files.flatMap(file => file.metadata?.tags ?? []))];

  const facts = [
    ['Format', series?.format && readable(series.format)],
    ['Status', series?.status && readable(series.status)], ['Country', series?.country],
    ['Started', series?.startDate], ['Ended', series?.endDate], ['Series volumes', series?.volumes],
    ['Series chapters', series?.chapters], ['Average score', series?.score != null ? `${series.score}/100` : null],
    ['Mean score', series?.meanScore != null ? `${series.meanScore}/100` : null], ['Popularity', series?.popularity],
  ].filter(([, value]) => value !== null && value !== undefined && value !== '');
  return <article className="overflow-hidden rounded-lg border border-[#504945] bg-[#32302f]">
    <div className="flex items-start gap-4 p-4 sm:gap-5 sm:p-5">
      <CoverImage candidates={series?.cover ? [{ url: series.cover, label: 'Series cover' }] : []} alt={`${title} cover`} className="aspect-[2/3] w-20 shrink-0 rounded object-cover sm:w-28" />
      <div className="min-w-0 flex-1">
        <div className="mb-2 flex flex-wrap items-center gap-2 text-[10px] text-[#928374]"><span className="rounded border border-[#504945] px-1.5 py-0.5">{[...new Set(group.files.map(file => file.source === 'putio' ? 'put.io' : 'Local'))].join(' + ')}</span><span>{group.files.length} {group.files.length === 1 ? 'file' : 'files'} · {size(group.files.reduce((total, file) => total + file.size, 0))}</span>{series?.adult && <span className="text-[#d79921]">Adult</span>}</div>
        <h2 className="break-words text-sm leading-relaxed text-[#ebdbb2] sm:text-base">{title}</h2>
        {series?.title.native && <p className="mt-1 text-xs text-[#928374]">{series.title.native}</p>}
        {!!series?.genres.length && <p className="mt-3 text-xs leading-relaxed text-[#d79921]">{series.genres.join(' · ')}</p>}
        {!!series?.staff.length && <p className="mt-2 text-xs leading-relaxed text-[#bdae93]">{[...new Set(series.staff.map(person => person.name))].join(', ')}</p>}
        {!series && <p className="mt-3 text-xs text-[#928374]">{meta?.source === 'manual' ? 'Manual title' : 'Folder / filename metadata'}</p>}
      </div>
    </div>
    {series?.description && <p className="line-clamp-3 px-4 pb-4 text-xs leading-relaxed text-[#bdae93] sm:px-5">{series.description}</p>}
    <details className="border-t border-[#504945] text-xs">
      <summary className="cursor-pointer px-4 py-3 text-[#a89984] hover:bg-[#3c3836] sm:px-5">Series details</summary>
      <div className="space-y-4 px-4 pb-5 sm:px-5">
        {series?.description && <p className="whitespace-pre-line leading-relaxed text-[#bdae93]">{series.description}</p>}
        {!!facts.length && <dl className="grid grid-cols-2 gap-x-5 gap-y-3 sm:grid-cols-3">{facts.map(([label, value]) => <div key={label}><dt className="mb-1 text-[#928374]">{label}</dt><dd className="text-[#ebdbb2]">{value}</dd></div>)}</dl>}
        {series && <div className="space-y-1 text-[#bdae93]">{Object.entries(series.title).filter(([, value]) => value).map(([kind, value]) => <p key={kind}><span className="capitalize text-[#928374]">{kind}: </span>{value}</p>)}{!!series.synonyms.length && <p><span className="text-[#928374]">Also known as: </span>{series.synonyms.join(' · ')}</p>}</div>}
        {!!tags.length && <div className="flex flex-wrap gap-1.5">{tags.map(tag => <span key={tag} className="rounded bg-[#3c3836] px-2 py-1 text-[#bdae93]">{tag}</span>)}</div>}
        {!!series?.staff.length && <ul className="space-y-1 text-[#bdae93]">{series.staff.map((person, index) => <li key={index}>{person.name}{person.native ? ` / ${person.native}` : ''}<span className="text-[#928374]"> · {person.role}</span></li>)}</ul>}
        {series && <div className="flex flex-wrap gap-4 text-[#83a598]"><a href={series.url} target="_blank" rel="noreferrer" className="hover:underline">AniList #{series.id} ↗</a>{series.malId && <a href={`https://myanimelist.net/manga/${series.malId}`} target="_blank" rel="noreferrer" className="hover:underline">MyAnimeList ↗</a>}<span className="text-[#928374]">Updated {new Date(series.fetchedAt).toLocaleDateString()}</span></div>}
      </div>
    </details>
    <ul aria-label={`${title} files`} className="border-t border-[#504945]">
      {groupVolumeParts(group.files).map(item => item.kind === 'parts'
        ? <VolumePartsRow key={item.key} item={item} />
        : <ComicRow key={item.file.id} file={item.file} />)}
    </ul>
  </article>;
}

function coverCandidates(file: Comic) {
  const meta = file.metadata;
  const publication = meta?.publication;
  const edition = publication?.edition;
  const useEditionCover = !!edition?.cover && publication?.cover?.language !== 'en';
  const volumeCover = publication?.cover ? { url: publication.cover.url, label: `Volume cover · ${publication.cover.language}` } : null;
  const editionCover = edition?.cover ? { url: edition.cover, label: 'Suggested English release cover' } : null;
  return [
    ...(useEditionCover ? [editionCover, volumeCover] : [volumeCover, editionCover]),
    meta?.series?.cover ? { url: meta.series.cover, label: 'Series cover (volume artwork unavailable)' } : null,
  ].filter((candidate): candidate is { url: string; label: string } => !!candidate);
}

function VolumePartsRow({ item }: { item: Extract<CatalogVolumeGroup, { kind: 'parts' }> }) {
  const first = item.files[0];
  const meta = first.metadata;
  const publication = meta?.publication;
  const edition = publication?.edition;
  const totalBytes = item.files.reduce((total, file) => total + file.size, 0);
  const sources = [...new Set(item.files.map(file => file.source === 'putio' ? 'put.io' : 'Local'))].join(' + ');
  const details = [sources, `${item.files.length} parts`, meta?.year, meta?.language, meta?.edition, size(totalBytes)].filter(Boolean).join(' · ');
  return <li className="border-b border-[#3c3836] px-4 py-3 last:border-0 sm:px-5">
    <div className="flex items-start gap-3">
      <CoverImage candidates={coverCandidates(first)} alt={`Vol. ${item.volume} cover`} className="h-20 w-14 shrink-0 rounded object-cover" />
      <div className="min-w-0 flex-1">
        <p className="text-sm text-[#ebdbb2]">Vol. {item.volume}</p>
        <p className="mt-1 text-xs text-[#928374]">{details}</p>
        <ul aria-label={`Vol. ${item.volume} parts`} className="mt-2.5 divide-y divide-[#3c3836] rounded border border-[#504945] bg-[#282828]/60">
          {item.files.map(part => <li key={part.id} className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
            <a href={part.link} title={part.name} className="min-w-0 truncate text-[#ebdbb2] hover:text-[#b8bb26]">Part {part.metadata?.part} <span className="text-[#928374]">↗</span></a>
            <div className="flex shrink-0 items-center gap-3 text-[#928374]">
              <span className="tabular-nums">{size(part.size)}</span>
              <Link to={`/metadata?q=${encodeURIComponent(part.name)}`} className="hover:text-[#ebdbb2]" aria-label={`Edit metadata for ${part.name}`}>Edit</Link>
            </div>
          </li>)}
        </ul>
      </div>
    </div>
    {(edition || publication?.cover) && <details className="mt-2 text-xs text-[#928374]"><summary className="cursor-pointer hover:text-[#bdae93]">Volume details</summary><div className="mt-3 space-y-3">
      {edition && <div className="space-y-1 rounded border border-[#504945] p-3"><p className="text-[#bdae93]">Suggested English release · {edition.title}</p><p>{[edition.publishers.join(', '), edition.published, edition.pages && `${edition.pages} print pages`].filter(Boolean).join(' · ')}</p>{!!edition.isbn.length && <p>ISBN: {edition.isbn.join(', ')}</p>}<a href={edition.url} target="_blank" rel="noreferrer" className="inline-block pt-1 text-[#83a598] hover:underline">Open Library ↗</a></div>}
      {publication?.cover && <p>Volume cover: MangaDex · {publication.cover.language === 'en' ? 'English' : publication.cover.language === 'ja' ? 'Japanese' : publication.cover.language}</p>}
    </div></details>}
  </li>;
}

function ComicRow({ file }: { file: Comic }) {
  const meta = file.metadata;
  const label = [meta?.volume && `Vol. ${meta.volume}`, meta?.chapter && `Ch. ${meta.chapter}`, meta?.part && `Part ${meta.part}`].filter(Boolean).join(' · ') || file.displayName || file.name;
  const publication = meta?.publication;
  const edition = publication?.edition;
  const candidates = coverCandidates(file);
  const details = [meta?.year, meta?.language, meta?.edition, size(file.size)].filter(Boolean).join(' · ');
  return <li className="border-b border-[#3c3836] px-4 py-3 last:border-0 sm:px-5">
    <div className="flex items-start justify-between gap-3">
      <CoverImage candidates={candidates} alt={`${label} cover`} className="h-20 w-14 shrink-0 rounded object-cover" />
      <div className="min-w-0 flex-1">
        <a href={file.link} title={file.name} className="break-words text-sm text-[#ebdbb2] hover:text-[#b8bb26]">{label} <span className="text-[#928374]">↗</span></a>
        <p className="mt-1 text-xs text-[#928374]">{file.source === 'putio' ? 'put.io' : 'Local'} · {details}</p>
      </div>
      <Link to={`/metadata?q=${encodeURIComponent(file.name)}`} className="shrink-0 text-xs text-[#928374] hover:text-[#ebdbb2]" aria-label={`Edit metadata for ${file.name}`}>Edit</Link>
    </div>
    <details className="mt-2 text-xs text-[#928374]"><summary className="cursor-pointer hover:text-[#bdae93]">File details</summary><div className="mt-3 space-y-3">
      {edition && <div className="space-y-1 rounded border border-[#504945] p-3"><p className="text-[#bdae93]">Suggested English release · {edition.title}</p><p>{[edition.publishers.join(', '), edition.published, edition.pages && `${edition.pages} print pages`].filter(Boolean).join(' · ')}</p>{!!edition.isbn.length && <p>ISBN: {edition.isbn.join(', ')}</p>}<a href={edition.url} target="_blank" rel="noreferrer" className="inline-block pt-1 text-[#83a598] hover:underline">Open Library ↗</a></div>}
      {publication?.cover && <p>Volume cover: MangaDex · {publication.cover.language === 'en' ? 'English' : publication.cover.language === 'ja' ? 'Japanese' : publication.cover.language}</p>}
      <p className="break-all">{file.folder || 'Local'} / {file.name}</p>
    </div></details>
  </li>;
}
