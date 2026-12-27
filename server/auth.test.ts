import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  hashPassword,
  SessionManager,
  verifyEnvPasscode,
  verifyPassword,
} from './auth.ts';

describe('auth - password hashing & passcode verification', () => {
  it('hashes and verifies a valid password with scrypt', () => {
    const hash = hashPassword('SecurePass#2026');
    assert.ok(hash.includes(':'));
    assert.equal(verifyPassword('SecurePass#2026', hash), true);
    assert.equal(verifyPassword('WrongPass', hash), false);
    assert.equal(verifyPassword('SecurePass#2026', 'malformed-hash'), false);
  });

  it('verifies env passcode using constant-time sha256 comparison', () => {
    assert.equal(verifyEnvPasscode('my-secret-pass', 'my-secret-pass'), true);
    assert.equal(verifyEnvPasscode('my-secret-pas', 'my-secret-pass'), false);
  });
});

describe('auth - SessionManager', () => {
  it('issues, retrieves, and revokes a session token', () => {
    const mgr = new SessionManager();
    const session = mgr.issue({
      user_id: 'USR-001',
      auth_subject: 'admin@example.com',
      display_name: 'Admin',
      role: 'ADMIN',
    });

    assert.ok(session.token.length >= 32);
    assert.equal(mgr.get(session.token)?.user_id, 'USR-001');

    mgr.revoke(session.token);
    assert.equal(mgr.get(session.token), null);
  });

  it('revokes all sessions for a specific user via revokeByUser', () => {
    const mgr = new SessionManager();
    const s1 = mgr.issue({
      user_id: 'USR-001',
      auth_subject: 'a@example.com',
      display_name: 'A',
      role: 'CUSTOMER',
    });
    const s2 = mgr.issue({
      user_id: 'USR-001',
      auth_subject: 'a@example.com',
      display_name: 'A',
      role: 'CUSTOMER',
    });
    const sOther = mgr.issue({
      user_id: 'USR-002',
      auth_subject: 'b@example.com',
      display_name: 'B',
      role: 'CUSTOMER',
    });

    mgr.revokeByUser('USR-001');
    assert.equal(mgr.get(s1.token), null);
    assert.equal(mgr.get(s2.token), null);
    assert.equal(mgr.get(sOther.token)?.user_id, 'USR-002');
  });

  it('invalidates expired sessions on get', () => {
    const mgr = new SessionManager();
    const session = mgr.issue({
      user_id: 'USR-003',
      auth_subject: 'c@example.com',
      display_name: 'C',
      role: 'TECHNICIAN',
    });
    session.expires_at = Date.now() - 1000;
    assert.equal(mgr.get(session.token), null);
  });
});
