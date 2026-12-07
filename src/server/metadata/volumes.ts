import { languageCode } from './language';
import type { BookEdition, ComicMetadata, VolumeMetadata, VolumeCover } from '../../shared/metadata';

export type VolumeRange = { start: string; end: string | null; label: string };
export function parseVolumeRange(value?: string | null): VolumeRange | null {
  if (!value) return null;
  const match = /^\s*(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*$/.exec(value);
  if (!match) return null;
  const start = String(Number(match[1]));
  const end = match[2] ? String(Number(match[2])) : null;
  return { start, end, label: end ? `${start}-${end}` : start };
}
export const volumeNumber = (value?: string | null) => value && /^\d+(?:\.\d+)?$/.test(value) ? String(Number(value)) : null;

export function publicationFor(meta: ComicMetadata, extras?: VolumeExtras): VolumeMetadata {
  const range = parseVolumeRange(meta.volume);
  const number = range?.label ?? null;
  const exactCovers = number ? (extras?.covers.filter(cover => cover.volume === number) ?? []) : [];
  const covers = exactCovers.length ? exactCovers : (range ? (extras?.covers.filter(cover => cover.volume === range.start) ?? []) : []);
  const englishVolumes = new Set(extras?.covers.filter(cover => cover.language === 'en').map(cover => cover.volume));
  const japaneseVolumes = new Set(extras?.covers.filter(cover => cover.language === 'ja').map(cover => cover.volume));
  const differentNumbering = englishVolumes.size > 0 && japaneseVolumes.size > 0 && englishVolumes.size !== japaneseVolumes.size;
  const omnibus = /omnibus/i.test(meta.edition ?? '');
  const isRange = !!range?.end;
  const explicitLanguage = languageCode(meta.language);
  const explicitOther = explicitLanguage && explicitLanguage !== 'en';
  const language = explicitLanguage ?? (differentNumbering && (!omnibus || isRange) ? 'ja' : 'en');
  const cover = covers.find(cover => cover.language === language) ?? (!differentNumbering && !explicitLanguage ? covers.find(cover => cover.language === 'ja') : null) ?? null;
  // Edition records are suggested releases, not proof of the CBZ's publisher or page count.
  const edition: BookEdition | null = !explicitOther && (!differentNumbering || omnibus || isRange || explicitLanguage === 'en' || number === null)
    ? extras?.editions.find(edition => edition.volume === number && edition.language === 'eng') ?? null : null;
  return { number, part: meta.part ?? null, cover, edition, editionMatch: edition ? 'suggested' : 'none' };
}

export type VolumeExtras = {
  covers: VolumeCover[]; editions: BookEdition[]; mangaDexUrl?: string;
  fetchedAt: string; retryAt: number; error?: string;
};
