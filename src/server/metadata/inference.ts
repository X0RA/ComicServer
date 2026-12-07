import type { FileDetails, MetadataOverride, ComicMetadata, SeriesMetadata } from '../../shared/metadata';

export function cleanTitle(name: string): string {
  return name.replace(/\.cbz$/i, '').replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .replace(/\b(?:vol(?:ume)?\.?|v|chap(?:ter)?\.?|ch\.?|c|part)\s*\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?/gi, '')
    .replace(/[_]+/g, ' ').replace(/\s+/g, ' ').replace(/^[\s-]+|[\s-]+$/g, '').trim() || name.replace(/\.cbz$/i, '');
}
export function inferDetails(name: string): FileDetails {
  const take = (pattern: RegExp) => pattern.exec(name)?.[1]?.replace(/\s+/g, '');
  const result: FileDetails = {};
  const candidates: FileDetails = {
    volume: take(/\b(?:vol(?:ume)?\.?|v)\s*(\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?)/i),
    chapter: take(/\b(?:chap(?:ter)?\.?|ch\.?|c)\s*(\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?)/i),
    part: take(/\bpart\s*(\d+)/i), year: take(/[([]((?:19|20)\d{2})[)\]]/),
    language: take(/[([](English|Japanese|French|Spanish|German|Italian)[)\]]/i),
    edition: take(/\b(Omnibus|Digital|Deluxe|Uncensored|Colorized)\b/i),
  };
  for (const [key, value] of Object.entries(candidates)) if (value) result[key as keyof FileDetails] = value;
  return result;
}
export function describeComic(name: string, folder: string | null, series: SeriesMetadata | null, overrides: MetadataOverride = {}): ComicMetadata {
  const inferred = inferDetails(name);
  const details = { ...inferred, ...overrides };
  const title = overrides.title || series?.title.english || series?.title.romaji || series?.title.native || (folder ? cleanTitle(folder) : cleanTitle(name));
  const suffix = [details.volume && `Vol. ${details.volume}`, details.chapter && `Ch. ${details.chapter}`, details.part && `Part ${details.part}`].filter(Boolean);
  return { ...details, title, displayName: [title, ...suffix].join(' — '),
    source: overrides.title ? 'manual' : series ? 'anilist' : folder ? 'folder' : 'filename',
    series, tags: [...new Set([...(series?.tags ?? []), ...(overrides.tags ?? [])])], inferred, overrides };
}

export const normalizeTitle = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
export function filenameTitle(name: string) {
  // Release/author suffixes after a numbered volume are not part of a series title.
  const prefix = name.replace(/\.cbz$/i, '').replace(/\[[^\]]*\]/g, ' ').replace(/_/g, ' ').split(/\b(?:vol(?:ume)?\.?|v|chap(?:ter)?\.?|ch\.?|c|part)\s*\d/i)[0];
  return cleanTitle(prefix).replace(/\s+(?:19|20)\d{2}(?:\s|$).*$/, '').replace(/\s+[-–]?\s*(?:digital|scanlation|retail|complete)\s*$/i, '').replace(/\s+-\s*$/, '').trim();
}
