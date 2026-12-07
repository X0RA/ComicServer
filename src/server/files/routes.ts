import { resolve, sep, relative, basename } from 'node:path';
import { readdir, stat, lstat, mkdir, rm, unlink } from 'node:fs/promises';
import { publicPath, publishFile, localFileHeaders, publishing, assertAvailable, reservePaths } from './local-files';
import { sameOrigin, readJson, RequestError } from '../http/request-policy';
import { splitCbz } from './split-cbz';
import { catalogId } from '../catalog/build';
import { catalogCors } from '../http/cors';
import type { CatalogSource } from '../catalog/source';
import type { MetadataStore } from '../metadata/store';
import { downloadFile } from './downloads';

export function createPublicFilesHandler(root: string) {
  return async (request: Request): Promise<Response> => {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: catalogCors });
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response('Method not allowed', { status: 405, headers: { ...catalogCors, Allow: 'GET, HEAD, OPTIONS' } });
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response('Bad request', { status: 400, headers: catalogCors });
    }
    if (!pathname.startsWith('/files/')) return new Response('Not found', { status: 404, headers: catalogCors });
    const path = resolve(root, `.${pathname.slice(6)}`);
    if (!path.startsWith(root + sep) || pathname.includes('\0')) {
      return new Response('Not found', { status: 404, headers: catalogCors });
    }
    let safePath = path;
    try { safePath = await publicPath(root, pathname.slice(7)); }
    catch { return new Response('Not found', { status: 404, headers: catalogCors }); }
    const file = Bun.file(safePath);
    if (!(await file.exists())) {
      return new Response('Not found', { status: 404, headers: catalogCors });
    }
    const headers: Record<string, string> = {
      ...catalogCors,
      ...localFileHeaders(basename(safePath)),
      'Content-Length': String(file.size),
      'Content-Type': file.type || 'application/octet-stream',
    };
    return new Response(request.method === 'HEAD' ? null : file, { headers });
  };
}

export function createFilesHandler(root: string, catalogSource: CatalogSource, metadataStore: MetadataStore, filesChanged: () => void, maxDownloadBytes: number) {
  const localId = (path: string) => catalogId('file', relative(root, path).split(sep).join('/'));
  const handlePublic = createPublicFilesHandler(root);
  const splitting = new Set<string>();
  const downloads = new Set<string>();
  return async (request: Request): Promise<Response | null> => {
    if (new URL(request.url).pathname.startsWith('/files/') && request.method === 'OPTIONS') return handlePublic(request);
    if (request.method === "POST" && new URL(request.url).pathname === "/api/manage") {
      if (!sameOrigin(request)) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        const body = await readJson(request);
        const { action, path = "", name, url } = body;
        if (typeof path !== "string" || path.includes("\0")) throw new Error("Invalid path");
        const canonicalRoot = root;
        const canonicalTarget = await publicPath(root, path);
        await catalogSource.read("http://localhost");
        if (canonicalTarget !== canonicalRoot && !canonicalTarget.startsWith(canonicalRoot + sep)) throw new Error("Invalid path");
        assertAvailable([canonicalTarget]);
        for (const active of [...splitting, ...downloads, ...publishing]) {
          if (canonicalTarget === active || active.startsWith(canonicalTarget + sep)) throw new Error("A file in this location is being processed");
        }
        if (action === "split") {
          splitting.add(canonicalTarget);
          try {
            const result = await splitCbz(canonicalTarget, body.options);
            if (result.parts.length) metadataStore.transfer(localId(canonicalTarget), result.parts.map(name => localId(resolve(canonicalTarget, '..', name))), true);
            filesChanged();
            return Response.json(result);
          }
          finally { splitting.delete(canonicalTarget); }
        }
        if (action === "delete") {
          if (canonicalTarget === canonicalRoot) throw new Error("Cannot delete the root folder");
          const lock = reservePaths([canonicalTarget]);
          try { await rm(canonicalTarget, { recursive: true }); metadataStore.removeLocalPath(relative(root, canonicalTarget).split(sep).join('/')); } finally { lock.release(); }
        } else {
          const automaticName = action === "download" && (name == null || (typeof name === "string" && !name.trim()));
          if (!automaticName && (typeof name !== "string" || !name.trim() || name.startsWith(".") || /[\\/\x00]/.test(name))) throw new Error("Enter a valid name without slashes");
          const directory = action === "rename" ? resolve(canonicalTarget, "..") : canonicalTarget;
          const destination = automaticName ? "" : resolve(directory, name);
          if (action === "mkdir") {
            const lock = reservePaths([destination]);
            try { await mkdir(destination); } finally { lock.release(); }
          } else if (action === "rename") {
            const lock = reservePaths([canonicalTarget, destination]);
            try {
              if (!(await stat(canonicalTarget)).isFile()) throw new Error("Only files can be renamed");
              if (destination !== canonicalTarget) {
                await publishFile(canonicalTarget, destination, undefined, lock.owner);
                await unlink(canonicalTarget);
                metadataStore.transfer(localId(canonicalTarget), [localId(destination)]);
              }
            } finally { lock.release(); }
          } else if (action === "download") {
            return await downloadFile(request, { directory, url, name, automaticName, maxDownloadBytes, downloads, filesChanged });
          } else throw new Error("Unknown action");
        }
        filesChanged();
        return Response.json({ ok: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const message = code === "EEXIST" ? "That name already exists" : code === "ENOENT" ? "File or folder not found" : error instanceof Error && !code ? error.message : "Filesystem operation failed";
        return Response.json({ error: message }, { status: error instanceof RequestError ? error.status : 400 });
      }
    }
    if (!['GET', 'HEAD'].includes(request.method)) return null;
    let pathname: string;
    const rawPath = new URL(request.url).pathname;
    try {
      pathname = decodeURIComponent(rawPath);
    } catch {
      return new Response("Bad request", { status: 400, headers: rawPath.startsWith('/files/') ? catalogCors : undefined });
    }

    if (pathname === "/api/files" || pathname.startsWith("/api/files/")) {
      const relative = pathname.slice("/api/files".length).replace(/^\/+/, "");
      try {
        const directory = await publicPath(root, relative);
        if (!(await stat(directory)).isDirectory()) return new Response("Not found", { status: 404 });
        const names = await readdir(directory, { withFileTypes: true });
        const filtered = names.filter(entry => entry.name !== "index.html" && !entry.name.startsWith(".") && !publishing.has(resolve(directory, entry.name)) && (entry.isDirectory() || entry.isFile()))
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        const entries = (await Promise.all(filtered.map(async entry => {
          const path = [relative, entry.name].filter(Boolean).join("/");
          if (entry.isDirectory()) return { name: entry.name, type: "directory" as const, path };
          const info = await lstat(resolve(directory, entry.name)).catch(() => null);
          if (!info || !info.isFile()) return null;
          return { name: entry.name, type: "file" as const, path, size: info.size };
        }))).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        return Response.json(entries);
      } catch {
        return new Response("Not found", { status: 404 });
      }
    }

    if (!pathname.startsWith("/files/")) return null;
    return handlePublic(request);
  };
}
