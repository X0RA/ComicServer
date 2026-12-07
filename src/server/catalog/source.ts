import { buildCatalog } from './build';
import type { CatalogFolder } from '../../shared/catalog';
// One disk snapshot shared by readers, metadata workers, and tabs. Watchers invalidate it.
export class CatalogSource {
  version = 0;
  private generation = 0;
  private fingerprint = '';
  private until = 0;
  private pending: Promise<CatalogFolder> | null = null;
  private byBase = new Map<string, CatalogFolder>();
  constructor(private root: string, private onScan: (tree: CatalogFolder) => void = () => {}, private ttl = 30_000) {}
  invalidate() { this.generation++; this.until = 0; this.pending = null; }
  async read(base: string): Promise<CatalogFolder> {
    const url = new URL(base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid catalog base URL');
    if (this.until && this.until <= Date.now()) this.invalidate();
    if (!this.pending) {
      const generation = this.generation;
      const job = buildCatalog(this.root, 'http://catalog.internal').then(tree => {
        if (generation !== this.generation) return tree;
        this.onScan(tree); this.until = Date.now() + this.ttl;
        const fingerprint = JSON.stringify(tree);
        if (fingerprint !== this.fingerprint) { this.fingerprint = fingerprint; this.version++; this.byBase.clear(); }
        return tree;
      }).catch(error => { if (this.pending === job) this.pending = null; throw error; });
      this.pending = job;
    }
    const generation = this.generation; const tree = await this.pending;
    if (generation !== this.generation) return this.read(base);
    let result = this.byBase.get(base);
    if (!result) {
      const prefix = base.replace(/\/+$/, '');
      const visit = (folder: CatalogFolder): CatalogFolder => ({ ...folder, children: folder.children.map(child => child.type === 'folder' ? visit(child) : { ...child, link: prefix + new URL(child.link).pathname }) });
      result = visit(tree);
      if (this.byBase.size >= 8) this.byBase.delete(this.byBase.keys().next().value!);
      this.byBase.set(base, result);
    }
    return result;
  }
}
