import { publishFile, reservePaths } from './local-files';
import { createWriteStream } from 'node:fs';
import { lstat, stat, mkdtemp, rm, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as yauzl from 'yauzl';
import * as yazl from 'yazl';
import CRC32 from 'crc-32';

const images = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif', '.jxl', '.tif', '.tiff']);
const pageImages = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif']);
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
type SplitOptions = { mode: 'size' | 'parts'; value: number };

function isPageImage(fileName: string): boolean {
  const segments = fileName.split('/');
  if (segments.some(part => !part || part === '__MACOSX' || part.startsWith('.'))) return false;
  return pageImages.has(extname(fileName).toLowerCase());
}

function openZip(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => yauzl.open(path, { lazyEntries: true, autoClose: false }, (error, zip) => error ? reject(error) : resolve(zip)));
}
function entries(zip: yauzl.ZipFile): Promise<yauzl.Entry[]> {
  return new Promise((resolve, reject) => {
    const result: yauzl.Entry[] = [];
    zip.on('error', reject);
    zip.on('entry', (entry: yauzl.Entry) => { if (!entry.fileName.endsWith('/')) result.push(entry); zip.readEntry(); });
    zip.once('end', () => resolve(result));
    zip.readEntry();
  });
}

function plan(pages: yauzl.Entry[], options: SplitOptions, firstPartOverhead = 0): yauzl.Entry[][] {
  if (options.mode === 'size') {
    const groups: yauzl.Entry[][] = [];
    let current: yauzl.Entry[] = [], size = firstPartOverhead;
    for (const entry of pages) {
      // Images are stored uncompressed in the output, so budget their actual size.
      const bytes = images.has(extname(entry.fileName).toLowerCase()) ? entry.uncompressedSize : entry.compressedSize;
      if (current.length && size + bytes > options.value * 1024 ** 2) { groups.push(current); current = []; size = 0; }
      current.push(entry); size += bytes;
    }
    if (current.length) groups.push(current);
    return groups;
  }
  if (options.value > pages.length) throw new Error(`Cannot create ${options.value} parts from ${pages.length} pages`);
  // Choose consecutive boundaries near each size target, reserving one page per remaining part.
  const sums = [0];
  for (const entry of pages) sums.push(sums.at(-1)! + entry.uncompressedSize);
  const groups: yauzl.Entry[][] = [];
  let start = 0;
  for (let part = 1; part < options.value; part++) {
    const limit = pages.length - (options.value - part);
    const target = sums.at(-1)! * part / options.value;
    let end = start + 1;
    if (!sums.at(-1)) end = Math.min(limit, Math.max(end, Math.round(pages.length * part / options.value)));
    else while (end < limit && Math.abs(sums[end + 1] - target) < Math.abs(sums[end] - target)) end++;
    groups.push(pages.slice(start, end)); start = end;
  }
  groups.push(pages.slice(start));
  return groups;
}

async function writePart(source: yauzl.ZipFile, items: yauzl.Entry[], path: string) {
  const output = new yazl.ZipFile();
  const abort = new AbortController();
  const fail = (error: Error) => { abort.abort(error); (output.outputStream as Readable).destroy(error); };
  output.on('error', fail);
  source.on('error', fail);
  const writing = pipeline(output.outputStream, createWriteStream(path, { flags: 'wx' }), { signal: abort.signal });
  // Attach immediately so errors while registering entries cannot become unhandled rejections.
  void writing.catch(() => {});
  try {
    for (const entry of items) {
      output.addReadStreamLazy(entry.fileName, {
        size: entry.uncompressedSize,
        compress: !images.has(extname(entry.fileName).toLowerCase()),
        mtime: entry.getLastModDate(),
      }, callback => {
        source.openReadStream(entry, (error, input) => {
          if (error) { callback(error, undefined!); return; }
          let checksum = 0;
          const verify = new Transform({
            transform(chunk: Buffer, _encoding, done) { checksum = CRC32.buf(chunk, checksum); done(null, chunk); },
            flush(done) { done((checksum >>> 0) === entry.crc32 ? undefined : new Error(`Corrupt entry: ${entry.fileName}`)); },
          });
          callback(null, verify);
          void pipeline(input, verify, { signal: abort.signal }).catch(fail);
        });
      });
    }
    output.end();
    await writing;
  } catch (error) {
    fail(error as Error);
    await writing.catch(() => {});
    throw error;
  } finally { source.removeListener('error', fail); }
  // Reopen the completed archive and confirm its directory and checksums before publishing.
  const check = await openZip(path);
  try {
    const actual = await entries(check);
    if (actual.length !== items.length || actual.some((entry, i) => entry.fileName !== items[i].fileName || entry.crc32 !== items[i].crc32 || entry.uncompressedSize !== items[i].uncompressedSize)) {
      throw new Error('Output archive verification failed');
    }
  } finally { check.close(); }
}

export async function splitCbz(path: string, options: SplitOptions, publish = publishFile) {
  if (!options || !['size', 'parts'].includes(options.mode) || !Number.isFinite(options.value) || options.value <= 0 || (options.mode === 'parts' && (!Number.isInteger(options.value) || options.value < 2))) {
    throw new Error('Choose a positive size or a whole number of parts (at least 2)');
  }
  const reservation = reservePaths([path]);
  try {
    const original = await stat(path);
    if (extname(path).toLowerCase() !== '.cbz' || !original.isFile()) throw new Error('Select a CBZ file');
    const source = await openZip(path);
    let temporary: string | undefined;
    const published: string[] = [];
    let outputReservation: ReturnType<typeof reservePaths> | undefined;
    try {
      const all = await entries(source);
      const metadata: yauzl.Entry[] = [], pages: yauzl.Entry[] = [], extras: yauzl.Entry[] = [];
      for (const entry of all) {
        if (basename(entry.fileName).toLowerCase() === 'comicinfo.xml') metadata.push(entry);
        else if (isPageImage(entry.fileName)) pages.push(entry);
        else extras.push(entry);
      }
      pages.sort((a, b) => natural.compare(a.fileName, b.fileName));
      if (!pages.length) throw new Error('No pages found in the archive');
      const extraBytes = extras.reduce((sum, entry) => sum + (images.has(extname(entry.fileName).toLowerCase()) ? entry.uncompressedSize : entry.compressedSize), 0);
      const parts = plan(pages, options, extraBytes);
      if (parts.length < 2) throw new Error('No split needed at this size. Original kept.');
      const stem = basename(path, extname(path));
      const names = parts.map((_, i) => `${stem} - Part ${String(i + 1).padStart(Math.max(2, String(parts.length).length), '0')}.cbz`);
      outputReservation = reservePaths(names.map(name => join(dirname(path), name)), reservation.owner);
      for (const name of names) {
        try { await lstat(join(dirname(path), name)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        throw new Error(`Already exists: ${name}`);
      }
      temporary = await mkdtemp(join(dirname(path), '.split-'));
      for (let i = 0; i < parts.length; i++) await writePart(source, [...metadata, ...(i === 0 ? extras : []), ...parts[i]], join(temporary, names[i]));
      for (const name of names) {
        const destination = join(dirname(path), name);
        await publish(join(temporary, name), destination, undefined, reservation.owner); // Exclusive publication: never overwrite.
        published.push(destination);
      }
      const current = await stat(path);
      if (current.ino !== original.ino || current.size !== original.size || current.mtimeMs !== original.mtimeMs) throw new Error('Original changed during splitting; original kept');
      source.close();
      await unlink(path);
      return { ok: true, parts: names };
    } catch (error) {
      for (const destination of published) await unlink(destination);
      throw error;
    } finally {
      source.close();
      try { if (temporary) await rm(temporary, { recursive: true, force: true }); }
      finally { outputReservation?.release(); }
    }
  } finally { reservation.release(); }
}
