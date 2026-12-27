import { Pool } from 'pg';

function shouldUseSsl(connectionString: string): boolean {
  if (connectionString.includes('sslmode=disable')) return false;
  if (connectionString.includes('sslmode=require')) return true;
  const isLocal =
    connectionString.includes('localhost') ||
    connectionString.includes('127.0.0.1');
  return !isLocal;
}

export class PostgresPersistence {
  private pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      ssl: shouldUseSsl(connectionString) ? { rejectUnauthorized: false } : false,
      max: 5,
    });
  }

  public async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_state (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS user_sessions (
        token TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        expires_at BIGINT NOT NULL
      );
    `);
  }

  public async loadState<T>(): Promise<T | null> {
    const res = await this.pool.query<{ payload: T }>(
      `SELECT payload FROM dispatch_state WHERE id = 'main' LIMIT 1`,
    );
    return res.rows[0]?.payload ?? null;
  }

  public async saveState(payload: unknown): Promise<void> {
    await this.pool.query(
      `INSERT INTO dispatch_state (id, payload, updated_at)
       VALUES ('main', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE
       SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [JSON.stringify(payload)],
    );
  }

  public async loadSessions<T>(): Promise<T[]> {
    const now = Date.now();
    await this.pool.query(`DELETE FROM user_sessions WHERE expires_at <= $1`, [now]);
    const res = await this.pool.query<{ payload: T }>(
      `SELECT payload FROM user_sessions WHERE expires_at > $1`,
      [now],
    );
    return res.rows.map((r) => r.payload);
  }

  public async upsertSession(token: string, payload: unknown, expiresAt: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO user_sessions (token, payload, expires_at)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (token) DO UPDATE
       SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at`,
      [token, JSON.stringify(payload), expiresAt],
    );
  }

  public async deleteSession(token: string): Promise<void> {
    await this.pool.query(`DELETE FROM user_sessions WHERE token = $1`, [token]);
  }

  public async deleteSessionsByUser(userId: string): Promise<void> {
    await this.pool.query(`DELETE FROM user_sessions WHERE payload->>'user_id' = $1`, [userId]);
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
