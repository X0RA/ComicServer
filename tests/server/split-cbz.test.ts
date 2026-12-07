import { test, expect } from 'bun:test';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import * as yazl from 'yazl';
import * as yauzl from 'yauzl';
import { splitCbz } from '../../src/server/files/split-cbz';

async function fixture(run: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'cbz-test-'));
  const path = join(dir, 'Comic.cbz');
  try {
    const zip = new yazl.ZipFile();
    const writing = pipeline(zip.outputStream, createWriteStream(path));
    for (const name of ['page10.jpg', 'page2.jpg', 'page1.jpg', 'page3.jpg']) zip.addBuffer(Buffer.alloc(1000, name.charCodeAt(4)), name, { compress: false });
    zip.addBuffer(Buffer.from('<ComicInfo/>'), 'ComicInfo.xml');
    zip.end(); await writing;
    await run(path);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
async function contents(path: string): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => yauzl.open(path, { lazyEntries: true }, (error, zip) => {
    if (error) return reject(error);
    const result = new Map<string, Buffer>();
    zip.on('error', reject);
    zip.on('entry', entry => zip.openReadStream(entry, (error, stream) => {
      if (error) return reject(error);
      const chunks: Buffer[] = [];
      stream.on('data', chunk => chunks.push(chunk)); stream.on('error', reject);
      stream.on('end', () => { result.set(entry.fileName, Buffer.concat(chunks)); zip.readEntry(); });
    }));
    zip.on('end', () => resolve(result)); zip.readEntry();
  }));
}

test('exact parts preserve natural order, page bytes and metadata, then remove original', async () => fixture(async path => {
  const before = await contents(path);
  const result = await splitCbz(path, { mode: 'parts', value: 3 });
  expect(result.parts).toHaveLength(3);
  const pageNames: string[] = [];
  for (const name of result.parts) {
    const part = await contents(join(path, '..', name));
    expect(part.get('ComicInfo.xml')).toEqual(before.get('ComicInfo.xml'));
    for (const [name, data] of part) { expect(data).toEqual(before.get(name)!); if (name !== 'ComicInfo.xml') pageNames.push(name); }
  }
  expect(pageNames).toEqual(['page1.jpg', 'page2.jpg', 'page3.jpg', 'page10.jpg']);
  expect(await Bun.file(path).exists()).toBe(false);
}));

test('size mode keeps oversized pages whole', async () => fixture(async path => {
  const result = await splitCbz(path, { mode: 'size', value: .0005 });
  expect(result.parts).toHaveLength(4);
  for (const name of result.parts) expect((await contents(join(path, '..', name))).size).toBe(2);
}));

test('no-op and invalid options keep the original', async () => fixture(async path => {
  const before = await readFile(path);
  for (const options of [{mode:'size',value:600}, {mode:'parts',value:5}, {mode:'parts',value:0}, {mode:'size',value:-1}, {mode:'parts',value:2.5}] as const) {
    await expect(splitCbz(path, options)).rejects.toThrow();
    expect(await readFile(path)).toEqual(before);
  }
}));

test('existing output never gets overwritten and original is kept', async () => fixture(async path => {
  const existing = join(path, '..', 'Comic - Part 02.cbz');
  await writeFile(existing, 'keep me');
  await expect(splitCbz(path, {mode:'parts',value:2})).rejects.toThrow('Already exists');
  expect(await readFile(existing, 'utf8')).toBe('keep me');
  expect(await Bun.file(path).exists()).toBe(true);
}));

test('corrupt page fails CRC verification and removes partial output', async () => fixture(async path => {
  const data = await readFile(path);
  // Corrupt the payload of the first stored entry, preserving ZIP structure.
  const offset = 30 + data.readUInt16LE(26) + data.readUInt16LE(28);
  data[offset] ^= 255;
  await writeFile(path, data);
  await expect(splitCbz(path, {mode:'parts',value:2})).rejects.toThrow();
  expect(await readFile(path)).toEqual(data);
  expect(await readdir(join(path, '..'))).toEqual(['Comic.cbz']);
}));

test('split reserves all outputs through final publication and releases them on completion', async () => fixture(async path => {
  const { publishFile, assertAvailable } = await import('../../src/server/files/local-files');
  const destinations = [join(path, '..', 'Comic - Part 01.cbz'), join(path, '..', 'Comic - Part 02.cbz')];
  let publications = 0;
  await splitCbz(path, { mode: 'parts', value: 2 }, async (source, destination, operations, owner) => {
    expect(() => assertAvailable([path])).toThrow();
    for (const output of destinations) expect(() => assertAvailable([output])).toThrow();
    await publishFile(source, destination, operations, owner);
    for (const output of destinations) expect(() => assertAvailable([output])).toThrow();
    publications++;
  });
  expect(publications).toBe(2);
  expect(() => assertAvailable([path, ...destinations])).not.toThrow();
}));

test('non-image entries do not count as pages and cannot produce an image-less part', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cbz-nonimage-'));
  const path = join(dir, 'Single.cbz');
  try {
    const zip = new yazl.ZipFile();
    const writing = pipeline(zip.outputStream, createWriteStream(path));
    zip.addBuffer(Buffer.alloc(100, 1), '01.jpg', { compress: false });
    zip.addBuffer(Buffer.from('release notes'), 'notes.txt');
    zip.addBuffer(Buffer.from('junk'), '__MACOSX/._01.jpg');
    zip.end(); await writing;
    await expect(splitCbz(path, { mode: 'parts', value: 2 })).rejects.toThrow('Cannot create 2 parts from 1 pages');
    expect(await Bun.file(path).exists()).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('splitting preserves hidden/dot extras and accounts for extras size in size mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cbz-extras-'));
  const path = join(dir, 'WithExtras.cbz');
  try {
    const zip = new yazl.ZipFile();
    const writing = pipeline(zip.outputStream, createWriteStream(path));
    zip.addBuffer(Buffer.alloc(4000, 1), '01.jpg', { compress: false });
    zip.addBuffer(Buffer.alloc(4000, 2), '02.jpg', { compress: false });
    zip.addBuffer(Buffer.alloc(4000, 3), '.annotations/notes.bin', { compress: false });
    zip.end(); await writing;
    // Target ~10 KB: two 4 KB pages alone would fit, but with the 4 KB attachment in part 1 it must split into 2 parts.
    const result = await splitCbz(path, { mode: 'size', value: 10000 / (1024 ** 2) });
    expect(result.parts).toHaveLength(2);
    const part1 = await contents(join(dir, result.parts[0]));
    const part2 = await contents(join(dir, result.parts[1]));
    expect(part1.has('.annotations/notes.bin')).toBe(true);
    expect(part1.has('01.jpg')).toBe(true);
    expect(part2.has('02.jpg')).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
