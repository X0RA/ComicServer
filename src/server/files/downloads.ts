import { resolve } from 'node:path';
import { statfs, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { openDownload } from './download-fetch';
import { publishFile, reservePaths } from './local-files';

function downloadName(response: Response, finalUrl: string): string {
  const header = response.headers.get("content-disposition") ?? "";
  const extended = /(?:^|;)\s*filename\*\s*=\s*([^;]+)/i.exec(header)?.[1]?.trim();
  let decoded: string | undefined;
  if (extended) {
    const match = /^UTF-8'[^']*'(.*)$/i.exec(extended);
    if (match) {
      try { decoded = decodeURIComponent(match[1]); } catch { /* Use the plain filename instead. */ }
    }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]*))/i.exec(header);
  let urlName = new URL(finalUrl).pathname.split("/").pop() ?? "";
  try { urlName = decodeURIComponent(urlName); } catch { /* Keep undecodable URL text. */ }
  for (const candidate of [decoded, plain?.[1]?.replace(/\\(.)/g, "$1") ?? plain?.[2]?.trim(), urlName]) {
    const name = candidate?.split(/[\\/]/).pop()?.replace(/[\x00-\x1f\x7f]/g, "").trim();
    if (name && name !== "." && name !== "..") return name;
  }
  return "download";
}

type DownloadOptions = {
  directory: string; url: string; name?: string; automaticName: boolean;
  maxDownloadBytes: number; downloads: Set<string>; filesChanged: () => void;
};
export async function downloadFile(request: Request, { directory, url, name, automaticName, maxDownloadBytes, downloads, filesChanged }: DownloadOptions): Promise<Response> {
  const source = new URL(url);
  const abort = new AbortController();
  const disconnect = () => abort.abort();
  request.signal.addEventListener('abort', disconnect, { once: true });
  if (request.signal.aborted) abort.abort();
  let response: Response; let finalUrl: URL;
  try {
    ({ response, url: finalUrl } = await openDownload(source, abort.signal));
    if (!response.ok || !response.body) throw new Error(`Download failed (HTTP ${response.status})`);
  } catch (error) { abort.abort(); request.signal.removeEventListener('abort', disconnect); throw error; }
  const filename = automaticName ? downloadName(response, finalUrl.href) : name!;
  if (filename.startsWith('.') || /[\\/\x00-\x1f\x7f]/.test(filename)) {
    abort.abort(); request.signal.removeEventListener('abort', disconnect); throw new Error('Invalid download filename');
  }
  const length = Number(response.headers.get("content-length"));
  const total = !response.headers.get("content-encoding") && Number.isSafeInteger(length) && length > 0 ? length : null;
  const disk = await statfs(directory).catch(error => { abort.abort(); request.signal.removeEventListener('abort', disconnect); throw error; });
  const byteLimit = Math.min(maxDownloadBytes, Math.max(0, disk.bavail * disk.bsize - 32 * 1024 ** 2));
  if (byteLimit <= 0 || (total && total > byteLimit)) { abort.abort(); request.signal.removeEventListener('abort', disconnect); throw new Error('Download exceeds the configured size limit or available disk space'); }
  const temporary = resolve(directory, `.download-${crypto.randomUUID()}`);
  let downloadLock: ReturnType<typeof reservePaths>;
  try { downloadLock = reservePaths([temporary]); }
  catch (error) { abort.abort(); request.signal.removeEventListener('abort', disconnect); throw error; }
  downloads.add(temporary);
  const encoder = new TextEncoder();
  let connected = true;
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: object) => {
        if (connected) controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };
      let downloaded = 0;
      let lastUpdate = 0;
      try {
        send({ type: "progress", filename, downloaded, total });
        const counter = new Transform({
          transform(chunk, _encoding, callback) {
            downloaded += chunk.length;
            if (downloaded > byteLimit) { callback(new Error('Download exceeded its size limit')); return; }
            if (Date.now() - lastUpdate >= 150) {
              send({ type: "progress", filename, downloaded, total });
              lastUpdate = Date.now();
            }
            callback(null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream), counter, createWriteStream(temporary, { flags: "wx" }), { signal: abort.signal });
        await publishFile(temporary, resolve(directory, filename));
        filesChanged();
        send({ type: "done", filename, downloaded, total });
      } catch (error) {
        const message = (error as NodeJS.ErrnoException).code === "EEXIST" ? "That name already exists" : error instanceof Error && !(error as NodeJS.ErrnoException).code ? error.message : "Download failed";
        send({ type: "error", error: message });
      } finally {
        abort.abort(); request.signal.removeEventListener('abort', disconnect);
        downloads.delete(temporary); downloadLock.release();
        await rm(temporary, { force: true });
        if (connected) controller.close();
      }
    },
    cancel() { connected = false; abort.abort(); },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}
