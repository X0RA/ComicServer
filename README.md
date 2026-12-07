# ComicServer

A lightweight self-hosted comic & manga server built with [Bun](https://bun.sh), React, Vite, and Tailwind CSS. It serves local `.cbz` libraries and optional [put.io](https://put.io) files as a JSON catalog (`/contents.json`) with automatic metadata matching, volume covers, and web-based file management.

## Features

- **Dynamic catalog (`/contents.json`)** — Scans `public/` for `.cbz` files and serves a nested JSON tree with stable path-based IDs, ETags, and CORS enabled.
- **Web library & file manager** — Browse folders, create directories, rename/delete files, download archives from URLs, and split large `.cbz` files by target size or part count while preserving `ComicInfo.xml` and attachments.
- **Automatic metadata & covers** — Matches series in the background via AniList and enriches volumes with MangaDex covers and Open Library English edition info (persisted in SQLite under `.data/`, with manual search and overrides).
- **Optional put.io streaming** — Browse put.io folders and select `.cbz` files to include in `/contents.json`, streamed on demand via `/remote/<id>` with byte-range support without storing files locally.

## Quick Start

### Docker Compose

Put your `.cbz` files in `public/`, optionally copy `.env.example` to `.env`, and run:

```sh
docker compose up -d --build
```

The server listens on `http://localhost:3000` and persists `public/` and `.data/`.

### Local (Bun)

```sh
bun install
bun dev
```

- **Development:** `bun dev` runs the Vite frontend on `:3000` and the Bun API/file server on `:3001`.
- **Production:** `bun start` builds the frontend (`dist/`) and serves everything from Bun on `PORT` (default `3000`).

## Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /contents.json` | Full nested comic catalog with metadata and download links |
| `GET /files/<path>` | Direct local `.cbz` file downloads |
| `GET /remote/<id>` | Byte-range streaming proxy for served put.io files |
| `/`, `/browse/...`, `/catalog`, `/metadata`, `/put.io`, `/served` | Web UI |

Point any compatible reader at `http://localhost:3000/contents.json`.

## Configuration

Copy `.env.example` to `.env` to customize settings:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Server port |
| `HOST` | `127.0.0.1` | Bind address (set `0.0.0.0` for LAN access; set automatically in Docker) |
| `PUBLIC_BASE_URL` | *(request origin)* | Public origin used in catalog links behind a reverse proxy (e.g. `https://comics.example.com`) |
| `ALLOWED_HOSTS` | *(empty)* | Additional comma-separated allowed `Host` header hostnames |
| `MAX_DOWNLOAD_BYTES` | `10737418240` | Max bytes per URL download (10 GiB) |
| `PUTIO_OAUTH_TOKEN` | *(empty)* | Optional put.io OAuth token for browsing and streaming remote `.cbz` files |
| `METADATA_DB_PATH` | `.data/metadata.sqlite` | Override metadata SQLite database path |
| `SERVED_DB_PATH` | `.data/served.sqlite` | Override put.io served-selections SQLite database path |
| `AUTH_DB_PATH` | `.data/auth.sqlite` | Override admin auth & session SQLite database path |
| `TRUST_PROXY` | `false` | Set to `true` behind a single trusted reverse proxy that appends the peer IP to `X-Forwarded-For` and sets `X-Forwarded-Proto` |

### Authentication

On first launch, visiting the web UI redirects to `/setup` to create the single admin username and password (stored in `.data/auth.sqlite` with Argon2id). Once configured, `/setup` is permanently disabled and all admin pages, UI bundles, and `/api/*` endpoints require a valid session cookie via `/login`.

Public comic reader endpoints (`/contents.json`, `/files/*`, and `/remote/*`) remain accessible without authentication. When running behind a TLS reverse proxy, set `PUBLIC_BASE_URL` (e.g. `https://comics.example.com`) and `TRUST_PROXY=true`—and ensure the server port is only reachable through that proxy so forwarded headers cannot be spoofed. Use `bun start` or Docker for authenticated deployments (`bun dev` runs Vite locally without gating client dev bundles).

## Development

```sh
bun test        # Run backend & client tests
bun run check   # TypeScript typecheck
bun run build   # Build frontend bundle to dist/
```
