export type SeriesMetadata = {
  source: 'anilist'; id: number; malId: number | null; url: string;
  title: { romaji: string | null; english: string | null; native: string | null };
  synonyms: string[]; description: string | null; format: string | null; status: string | null;
  country: string | null; adult: boolean; startDate: string | null; endDate: string | null;
  volumes: number | null; chapters: number | null; genres: string[]; tags: string[];
  score: number | null; meanScore: number | null; popularity: number | null;
  cover: string | null; coverColor: string | null; banner: string | null;
  staff: { name: string; native: string | null; role: string }[]; fetchedAt: string;
};
export type FileDetails = { volume?: string; chapter?: string; part?: string; year?: string; language?: string; edition?: string };
export type MetadataOverride = FileDetails & { title?: string; tags?: string[] };
export type AutoMatch = {
  status: 'matched' | 'review' | 'no-match' | 'error';
  query: string; confidence?: number; seriesId?: number; candidates: { id: number; title: string; score: number }[];
  message?: string; checkedAt: string;
};
export type ComicMetadata = FileDetails & {
  autoMatch?: AutoMatch;
  publication?: VolumeMetadata;
  title: string; displayName: string; source: 'anilist' | 'folder' | 'filename' | 'manual';
  series: SeriesMetadata | null; tags: string[]; inferred: FileDetails; overrides: MetadataOverride;
};
export type VolumeCover = { volume: string; language: string; url: string; source: 'mangadex' };
export type BookEdition = {
  source: 'openlibrary'; url: string; title: string; volume: string | null;
  language: string; isbn: string[]; publishers: string[]; published: string | null;
  pages: number | null; cover: string | null;
};
export type VolumeMetadata = {
  number: string | null; part: string | null; cover: VolumeCover | null;
  edition: BookEdition | null; editionMatch: 'suggested' | 'none';
};
export type AutoStatus = { phase?: 'series' | 'volumes'; running: boolean; processed: number; total: number; matched: number; current: string | null; error: string | null; finishedAt: string | null };
