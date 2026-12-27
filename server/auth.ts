/**
 * Server-side Authentication, RBAC & Revocable Session Manager.
 * Follows SRS Section 3.2 & security baseline:
 * - No hardcoded passwords
 * - scrypt salted password hashing + timingSafeEqual
 * - Opaque random Bearer tokens stored in server memory (instant revocation supported)
 * - ADMIN_PASSCODE env var support + one-time first-run Admin claim when unset
 */

import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { UserRole } from '../src/shared/srs.ts';
import type { PostgresPersistence } from './db.ts';

export interface SystemUserRecord {
  user_id: string;
  auth_subject: string; // email or username lowercase
  display_name: string;
  role: UserRole;
  linked_entity_id?: string; // customer_id | center_id | technician_id
  password_hash: string; // salt:hex_scrypt
  active: boolean;
  created_at: string;
  last_login_at?: string;
}

export interface SessionRecord {
  token: string;
  user_id: string;
  auth_subject: string;
  display_name: string;
  role: UserRole;
  linked_entity_id?: string;
  is_preview: boolean;
  origin_admin_id?: string;
  created_at: string;
  expires_at: number;
}

declare global {
  namespace Express {
    interface Request {
      authSession?: SessionRecord;
      correlationId?: string;
    }
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derived = crypto.scryptSync(password, salt, keyBuf.length);
    return keyBuf.length === derived.length && crypto.timingSafeEqual(keyBuf, derived);
  } catch {
    return false;
  }
}

export function verifyEnvPasscode(input: string, envPasscode: string): boolean {
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(envPasscode).digest();
  return crypto.timingSafeEqual(a, b);
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export class SessionManager {
  private sessions = new Map<string, SessionRecord>();
  private db: PostgresPersistence | null = null;

  attachPersistence(db: PostgresPersistence): void {
    this.db = db;
  }

  async hydrateFromDb(): Promise<void> {
    if (!this.db) return;
    const rows = await this.db.loadSessions<SessionRecord>();
    for (const s of rows) {
      if (s && s.token && s.expires_at > Date.now()) {
        this.sessions.set(s.token, s);
      }
    }
  }

  issue(user: {
    user_id: string;
    auth_subject: string;
    display_name: string;
    role: UserRole;
    linked_entity_id?: string;
    is_preview?: boolean;
    origin_admin_id?: string;
  }): SessionRecord {
    const token = crypto.randomBytes(32).toString('base64url');
    const session: SessionRecord = {
      token,
      user_id: user.user_id,
      auth_subject: user.auth_subject,
      display_name: user.display_name,
      role: user.role,
      linked_entity_id: user.linked_entity_id,
      is_preview: Boolean(user.is_preview),
      origin_admin_id: user.origin_admin_id,
      created_at: new Date().toISOString(),
      expires_at: Date.now() + SESSION_TTL_MS,
    };
    this.sessions.set(token, session);
    this.db?.upsertSession(token, session, session.expires_at).catch(() => undefined);
    return session;
  }

  get(token: string): SessionRecord | null {
    const session = this.sessions.get(token);
    if (!session) return null;
    if (Date.now() > session.expires_at) {
      this.sessions.delete(token);
      this.db?.deleteSession(token).catch(() => undefined);
      return null;
    }
    return session;
  }

  revoke(token: string): void {
    this.sessions.delete(token);
    this.db?.deleteSession(token).catch(() => undefined);
  }

  revokeByUser(userId: string): void {
    for (const [token, s] of this.sessions.entries()) {
      if (s.user_id === userId) this.sessions.delete(token);
    }
    this.db?.deleteSessionsByUser(userId).catch(() => undefined);
  }
}

export const sessionManager = new SessionManager();

export function extractBearer(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  if (!header.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

export function attachOptionalAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = extractBearer(req);
  if (token) {
    const session = sessionManager.get(token);
    if (session) req.authSession = session;
  }
  next();
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearer(req);
  if (!token) {
    res.status(401).json({
      errorCode: 'UNAUTHORIZED',
      message: 'กรุณาเข้าสู่ระบบก่อนดำเนินการ',
      correlationId: req.correlationId,
    });
    return;
  }
  const session = sessionManager.get(token);
  if (!session) {
    res.status(401).json({
      errorCode: 'SESSION_EXPIRED',
      message: 'เซสชันหมดอายุหรือถูกยกเลิก กรุณาเข้าสู่ระบบใหม่',
      correlationId: req.correlationId,
    });
    return;
  }
  req.authSession = session;
  next();
}

export function requireRoles(...allowedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.authSession) {
      res.status(401).json({
        errorCode: 'UNAUTHORIZED',
        message: 'กรุณาเข้าสู่ระบบก่อนดำเนินการ',
        correlationId: req.correlationId,
      });
      return;
    }
    if (!allowedRoles.includes(req.authSession.role)) {
      res.status(403).json({
        errorCode: 'FORBIDDEN',
        message: 'บัญชีของคุณไม่มีสิทธิ์เข้าถึงข้อมูลหรือดำเนินการนี้',
        correlationId: req.correlationId,
      });
      return;
    }
    next();
  };
}
