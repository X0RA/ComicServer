import { Database } from 'bun:sqlite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const PASSWORD_HASH_OPTIONS = { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 } as const;
const DEFAULT_ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TOUCH_INTERVAL_MS = 60 * 1000;

type AdminRow = { username: string; password_hash: string; created_at: number };
type SessionRow = {
  token_hash: string;
  username: string;
  credential_hash: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
};

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const sha256Buf = (value: string) => createHash('sha256').update(value).digest();
const credentialFingerprint = (username: string, passwordHash: string) => sha256(`${username}\0${passwordHash}`);

let dummyHashPromise: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  return (dummyHashPromise ??= Bun.password.hash('dummy-password-for-timing-equalization', PASSWORD_HASH_OPTIONS));
}

export type AuthStoreOptions = {
  absoluteTtlMs?: number;
  idleTtlMs?: number;
};

export class AuthStore {
  private db: Database;
  private absoluteTtlMs: number;
  private idleTtlMs: number;

  constructor(path: string, options: AuthStoreOptions = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.absoluteTtlMs = options.absoluteTtlMs ?? DEFAULT_ABSOLUTE_TTL_MS;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.db = new Database(path, { create: true });
    if (path !== ':memory:') {
      try { chmodSync(path, 0o600); } catch { /* best-effort on non-POSIX filesystems */ }
    }
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS admin_user (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        credential_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);`);
    this.pruneExpired();
  }

  hasAdmin(): boolean {
    return !!this.db.query<{ id: number }, []>('SELECT id FROM admin_user WHERE id = 1').get();
  }

  getAdmin(): { username: string; passwordHash: string } | null {
    const row = this.db.query<AdminRow, []>('SELECT username, password_hash, created_at FROM admin_user WHERE id = 1').get();
    return row ? { username: row.username, passwordHash: row.password_hash } : null;
  }

  async createAdmin(username: string, password: string, now = Date.now()): Promise<{ username: string; credentialHash: string } | null> {
    if (this.hasAdmin()) return null;
    const passwordHash = await Bun.password.hash(password, PASSWORD_HASH_OPTIONS);
    try {
      this.db.query('INSERT INTO admin_user (id, username, password_hash, created_at) VALUES (1, ?, ?, ?)').run(username, passwordHash, now);
    } catch (error) {
      const code = (error as { code?: string })?.code ?? '';
      const message = error instanceof Error ? error.message : '';
      if (code.startsWith('SQLITE_CONSTRAINT') || message.includes('UNIQUE constraint failed') || message.includes('PRIMARY KEY')) {
        return null;
      }
      throw error;
    }
    return { username, credentialHash: credentialFingerprint(username, passwordHash) };
  }

  async verifyCredentials(username: string, password: string): Promise<{ username: string; credentialHash: string } | null> {
    const admin = this.getAdmin();
    const targetHash = admin ? admin.passwordHash : await getDummyHash();
    const usernameMatches = admin ? timingSafeEqual(sha256Buf(username), sha256Buf(admin.username)) : false;
    let passwordMatches = false;
    try {
      passwordMatches = await Bun.password.verify(password, targetHash);
    } catch {
      passwordMatches = false;
    }
    if (!admin || !usernameMatches || !passwordMatches) return null;
    return { username: admin.username, credentialHash: credentialFingerprint(admin.username, admin.passwordHash) };
  }

  createSession(username: string, credentialHash: string, now = Date.now()): { token: string; maxAgeSeconds: number } {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256(token);
    const expiresAt = now + this.absoluteTtlMs;
    this.db.query('INSERT INTO sessions (token_hash, username, credential_hash, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(tokenHash, username, credentialHash, now, now, expiresAt);
    return { token, maxAgeSeconds: Math.floor(this.absoluteTtlMs / 1000) };
  }

  validateSession(token: string, now = Date.now()): { username: string } | null {
    if (!token || token.length > 256) return null;
    const admin = this.getAdmin();
    if (!admin) return null;
    const tokenHash = sha256(token);
    const row = this.db.query<SessionRow, [string]>('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash);
    if (!row) return null;
    const expectedFingerprint = credentialFingerprint(admin.username, admin.passwordHash);
    const expired = row.expires_at <= now || now - row.last_seen_at > this.idleTtlMs;
    if (expired || row.credential_hash !== expectedFingerprint) {
      this.db.query('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    if (now - row.last_seen_at >= TOUCH_INTERVAL_MS) {
      this.db.query('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(now, tokenHash);
    }
    return { username: row.username };
  }

  revokeSession(token: string): void {
    if (!token) return;
    this.db.query('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  pruneExpired(now = Date.now()): void {
    this.db.query('DELETE FROM sessions WHERE expires_at <= ? OR last_seen_at < ?').run(now, now - this.idleTtlMs);
  }

  close(): void {
    this.db.close();
  }
}
