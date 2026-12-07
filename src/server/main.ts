import { mkdir, realpath } from 'node:fs/promises';
import { paths, defaultBaseUrl } from './paths';
import { createFilesHandler, createPublicFilesHandler } from './files/routes';
import { createStaticHandler } from './http/static';
import { createAppDispatcher } from './http/dispatch';
import { CatalogSource } from './catalog/source';
import { sweepStaging } from './files/local-files';
import { allowedHosts } from './http/request-policy';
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
import { AuthStore } from './auth/store';
import { createAuthController } from './auth/routes';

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

const authStore = new AuthStore(paths.authDatabase);
setInterval(() => authStore.pruneExpired(), 3600_000).unref();
const handleFiles = createFilesHandler(root, catalogSource, metadataStore, filesChanged, maxDownloadBytes);
const handlePublicFiles = createPublicFilesHandler(root);
const handleStatic = createStaticHandler(paths.dist);
let activeServer: Bun.Server<undefined> | undefined;
const auth = createAuthController(authStore, {
  getClientIp: request => activeServer?.requestIP(request)?.address ?? 'unknown',
});
const dispatch = createAppDispatcher({
  auth,
  catalog: handleCatalog,
  publicFiles: handlePublicFiles,
  remote: request => remoteStreamer.handle(request),
  covers: handleCover,
  metadata: handleMetadata,
  served: handleServed,
  putio: handlePutio,
  adminFiles: handleFiles,
  staticFiles: handleStatic,
});
const server = Bun.serve({
  idleTimeout: 0,
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),
  fetch(request) {
    return dispatch(request);
  },
});
activeServer = server;
console.log(`Serving ${root} at ${server.url}${authStore.hasAdmin() ? '' : ' (visit /setup to create the admin account)'}`);
