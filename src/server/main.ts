import { mkdir, realpath } from 'node:fs/promises';
import { paths, defaultBaseUrl } from './paths';
import { createFilesHandler } from './files/routes';
import { createStaticHandler } from './http/static';
import { CatalogSource } from './catalog/source';
import { sweepStaging } from './files/local-files';
import { allowedHosts, trustedHost } from './http/request-policy';
import { createCoverHandler } from './metadata/covers';
import { VolumeEnricher } from './metadata/enrichment';
import { watchCatalogChanges } from './catalog/watch';
import { AutoMetadata } from './metadata/automatic';
import { AniListClient } from './metadata/anilist';
import { MetadataStore } from './metadata/store';
import { createMetadataHandler } from './metadata/routes';
import { handlePutio } from './putio/browse-routes';
import { createCatalogHandler } from './catalog/routes';
import { ServedStore, servedCatalog } from './putio/served-store';
import { createServedHandler } from './putio/served-routes';
import { createRemoteStreamer } from './putio/stream';

allowedHosts(); // Validate public host configuration once at startup.
const handleCover = createCoverHandler();
await mkdir(paths.public, { recursive: true });
const root = await realpath(paths.public);
await sweepStaging(root);
setInterval(() => void sweepStaging(root), 86400_000).unref();
const maxDownloadBytes = Number(process.env.MAX_DOWNLOAD_BYTES ?? 10 * 1024 ** 3);
if (!Number.isSafeInteger(maxDownloadBytes) || maxDownloadBytes <= 0) throw new Error("MAX_DOWNLOAD_BYTES must be a positive integer");
const servedStore = new ServedStore(paths.servedDatabase);
const remoteStreamer = createRemoteStreamer(servedStore);
let remoteRevision = 0;
const handleServed = createServedHandler(servedStore, undefined, ids => { remoteStreamer.cancel(ids); metadataStore.remove(ids.map(id => 'putio-file-' + id)); remoteRevision++; filesChanged(); }, () => { remoteRevision++; filesChanged(); });
const metadataStore = new MetadataStore(paths.metadataDatabase);
const catalogSource = new CatalogSource(root, tree => metadataStore.reconcileLocal(tree));
function filesChanged() { catalogSource.invalidate(); automaticMetadata.notifyChange(); }
const serverInstance = crypto.randomUUID();
const catalogRevision = () => `${serverInstance}:${catalogSource.version}:${metadataStore.revision}:${remoteRevision}`;
const readMetadataCatalog = async () => {
  const tree = await catalogSource.read(defaultBaseUrl());
  const remote = servedCatalog(servedStore.list(), defaultBaseUrl());
  return remote ? { ...tree, children: [...tree.children, remote] } : tree;
};
const anilist = new AniListClient(metadataStore);
const automaticMetadata = new AutoMetadata(metadataStore, readMetadataCatalog, anilist);
const volumeEnricher = new VolumeEnricher(metadataStore, readMetadataCatalog);
automaticMetadata.afterScan = async () => { await volumeEnricher.run().catch(() => console.warn('Volume enrichment will retry later.')); };
const handleMetadata = createMetadataHandler(metadataStore, readMetadataCatalog, anilist, automaticMetadata, catalogRevision);
void automaticMetadata.start();
try {
  watchCatalogChanges(root, filesChanged, () => console.warn('File watcher unavailable; periodic metadata scans remain active.'));
} catch { console.warn('File watcher unavailable; periodic metadata scans remain active.'); }
setInterval(() => { void automaticMetadata.start(); }, 60_000).unref();
const handleCatalog = createCatalogHandler(root, process.env.PUBLIC_BASE_URL, base => servedCatalog(servedStore.list(), base), tree => metadataStore.enrich(tree), base => catalogSource.read(base), catalogRevision);

const handleFiles = createFilesHandler(root, catalogSource, metadataStore, filesChanged, maxDownloadBytes);
const handleStatic = createStaticHandler(paths.dist);
const server = Bun.serve({
  idleTimeout: 0,
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),
  async fetch(request) {
    if (!trustedHost(request)) return new Response("Unrecognized host", { status: 403 });
    const requestPath = new URL(request.url).pathname;
    if (requestPath === "/api/covers") return handleCover(request);
    if (requestPath === "/api/metadata") return handleMetadata(request);
    if (requestPath === "/api/served") return handleServed(request);
    if (requestPath.startsWith("/remote/")) return remoteStreamer.handle(request);
    if (requestPath === "/contents.json") return handleCatalog(request);
    if (requestPath.startsWith('/api/putio/')) return handlePutio(request);
    return await handleFiles(request) ?? handleStatic(request);
  },
});
console.log(`Serving ${root} at ${server.url}`);
