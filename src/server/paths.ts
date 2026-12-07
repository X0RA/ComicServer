import { resolve } from 'node:path';

export const projectRoot = resolve(import.meta.dir, '../..');
export function projectPath(path: string) {
  return path === ':memory:' ? path : resolve(projectRoot, path);
}
export const paths = {
  public: projectPath('public'),
  dist: projectPath('dist'),
  metadataDatabase: projectPath(process.env.METADATA_DB_PATH || '.data/metadata.sqlite'),
  servedDatabase: projectPath(process.env.SERVED_DB_PATH || '.data/served.sqlite'),
  authDatabase: projectPath(process.env.AUTH_DB_PATH || '.data/auth.sqlite'),
};
export const defaultBaseUrl = () => process.env.PUBLIC_BASE_URL?.trim() || `http://localhost:${process.env.PORT ?? 3000}`;
