import type { CatalogFolder } from '../../shared/catalog';
import { AniListClient, LookupError } from './anilist';
import { MetadataStore } from './store';
import { cleanTitle, normalizeTitle, filenameTitle } from './inference';
import type { AutoMatch, SeriesMetadata, AutoStatus } from '../../shared/metadata';

const generic = (value: string) => !normalizeTitle(value) || /^(?:\d+|manga|comics?|books?|digital|english|japanese|completed|ongoing|downloads?|volumes?\d*|chapters?\d*|parts?\d*|root|putio)$/i.test(normalizeTitle(value));
type MatchGroup = { key: string; queries: string[]; ids: string[] };
export function matchGroups(tree: CatalogFolder, protectedIds: Set<string>): MatchGroup[] {
  const groups = new Map<string, MatchGroup>();
  function visit(folder: CatalogFolder, ancestors: string[]) {
    const folderTitle = [...ancestors, ...(folder.id !== '0' && folder.id !== 'putio-root' ? [folder.name] : [])].reverse().map(cleanTitle).find(name => !generic(name));
    for (const child of folder.children) {
      if (child.type === 'folder') { visit(child, folder.id === '0' ? [] : [...ancestors, folder.name]); continue; }
      if (protectedIds.has(child.id)) continue;
      const fileTitle = filenameTitle(child.name);
      const primary = !generic(fileTitle) ? fileTitle : folderTitle;
      if (!primary) continue;
      // Do not spread a parent-folder guess across unrelated titles in a mixed folder.
      const queries = [primary];
      const withoutAuthor = primary.split(/\s+[-–]\s+/)[0];
      if (withoutAuthor !== primary && !generic(withoutAuthor)) queries.push(withoutAuthor);
      if (folderTitle && normalizeTitle(folderTitle) !== normalizeTitle(primary) && normalizeTitle(primary).includes(normalizeTitle(folderTitle))) queries.push(folderTitle);
      const key = `v2:${normalizeTitle(primary)}`;
      const group = groups.get(key) ?? { key, queries, ids: [] };
      group.ids.push(child.id);
      groups.set(key, group);
    }
  }
  visit(tree, []);
  return [...groups.values()];
}
function similarity(a: string, b: string) {
  if (a === b) return 1;
  if (Math.min(a.length, b.length) < 8) return 0;
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1)); previous = old;
    }
  }
  return 1 - row[b.length] / Math.max(a.length, b.length);
}
export function rankMatches(query: string, candidates: SeriesMetadata[]): AutoMatch {
  const normalized = normalizeTitle(query);
  const ranked = candidates.map(series => {
    const titles = [...Object.values(series.title), ...series.synonyms].filter((title): title is string => !!title);
    // An author suffix is evidence only when it agrees with AniList's actual staff.
    const creditedTitles = titles.flatMap(title => series.staff.filter(person => typeof person.name === 'string' && /story|art/i.test(person.role)).flatMap(person => [
      `${title} ${person.name}`, `${title} ${person.name.split(/\s+/).reverse().join(' ')}`,
    ]));
    const score = Math.max(0, ...[...titles, ...creditedTitles].map(title => similarity(normalized, normalizeTitle(title))));
    return { series, score };
  }).sort((a, b) => b.score - a.score);
  const best = ranked[0];
  // Short names need exact equality; editions, sequels and ambiguous aliases stay for review.
  const confident = best && best.score >= 0.94 && (!ranked[1] || best.score - ranked[1].score >= 0.08);
  return {
    status: confident ? 'matched' : candidates.length ? 'review' : 'no-match', query,
    ...(best ? { confidence: best.score } : {}), ...(confident ? { seriesId: best.series.id } : {}),
    candidates: ranked.slice(0, 5).map(({ series, score }) => ({ id: series.id, title: series.title.english || series.title.romaji || series.title.native || String(series.id), score })),
    checkedAt: new Date().toISOString(),
  };
}
export class AutoMetadata {
  status: AutoStatus = { running: false, processed: 0, total: 0, matched: 0, current: null, error: null, finishedAt: null };
  private running: Promise<void> | null = null;
  private changed = false;
  private forceNext = false;
  afterScan?: () => Promise<void>;
  notifyChange() {
    if (this.running) this.changed = true;
    else void this.start();
  }
  constructor(private store: MetadataStore, private catalog: () => Promise<CatalogFolder>, private client: Pick<AniListClient, 'lookup' | 'waitMs'>, private pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))) {}
  start(force = false): Promise<void> {
    if (this.running) { if (force) { this.forceNext = true; this.changed = true; } return this.running; }
    this.status = { running: true, processed: 0, total: 0, matched: 0, current: null, error: null, finishedAt: null };
    this.running = (async () => {
      do { this.changed = false; const forceThisPass = force || this.forceNext; this.forceNext = false; force = false; this.status.phase = 'series'; await this.run(forceThisPass);
        if (this.afterScan) { this.status.phase = 'volumes'; await this.afterScan(); } } while (this.changed);
    })().catch(() => { this.status.error = 'Automatic tagging could not scan the catalog. It will retry.'; }).finally(() => {
      this.status.running = false; this.status.current = null; this.status.finishedAt = new Date().toISOString(); this.running = null;
    });
    return this.running;
  }
  private async run(force: boolean) {
    let snapshot = await this.catalog();
    const idsIn = (tree: CatalogFolder) => {
      const ids = new Set<string>();
      const visit = (folder: CatalogFolder) => folder.children.forEach(node => node.type === 'folder' ? visit(node) : ids.add(node.id));
      visit(tree); return ids;
    };
    let currentIds = idsIn(snapshot);
    const groups = matchGroups(snapshot, this.store.protectedIds());
    this.status.total = groups.length;
    this.status.processed = 0;
    for (const group of groups) {
      this.status.current = group.queries[0];
      const previous = this.store.lookup(group.key);
      let result = previous?.result;
      let lookedUp = false;
      if (!previous || (previous.result.status === 'matched' && !this.store.series(previous.result.seriesId!)) || (previous.result.status !== 'matched' && (force || previous.retryAt <= Date.now()))) {
        lookedUp = true;
        try {
          // Search the more descriptive filename first; a shortened folder alias is a fallback.
          const candidates = new Map<number, SeriesMetadata>();
          for (const query of group.queries) {
            await this.pause(this.client.waitMs);
            const found = await this.client.lookup(query);
            found.forEach(series => { candidates.set(series.id, series); this.store.cache(series); });
            result = rankMatches(group.queries[0], [...candidates.values()]);
            if (result.status === 'matched') break;
          }
        } catch (error) {
          result = { status: 'error', query: group.queries[0], candidates: [], checkedAt: new Date().toISOString(), message: error instanceof LookupError ? error.message : 'AniList lookup failed; retry scheduled.' };
          this.status.error = result.message!;
        }
        if (result) this.store.saveLookup(group.key, result, Date.now() + (result.status === 'error' ? Math.max(this.client.waitMs, 60_000) : 7 * 86400_000));
      }
      if (result) {
        // Re-read membership after network waits. Removed files and manual corrections win.
        if (lookedUp || this.changed) { snapshot = await this.catalog(); currentIds = idsIn(snapshot); }
        this.status.matched += this.store.applyAutomatic(group.ids.filter(id => currentIds.has(id)), result);
      }
      this.status.processed++;
      // Stop this pass on upstream errors instead of hammering the service for every series.
      if (result?.status === 'error' && (!previous || previous.retryAt <= Date.now() || force)) break;
    }
  }
}
