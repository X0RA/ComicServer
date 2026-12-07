import type { ComicMetadata } from './metadata';
export type CatalogFile = {
  id: string;
  name: string;
  type: 'file';
  size: number;
  extension: 'cbz';
  link: string;
  displayName?: string;
  metadata?: ComicMetadata;
};
export type CatalogFolder = {
  id: string;
  name: string;
  type: 'folder';
  children: CatalogNode[];
};
export type CatalogNode = CatalogFile | CatalogFolder;
