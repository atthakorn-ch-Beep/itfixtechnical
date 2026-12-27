import crypto from 'node:crypto';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  extractBearer,
  hashPassword,
  requireAuth,
  sessionManager,
  verifyEnvPasscode,
  verifyPassword,
} from '../auth.ts';
import { store } from '../store.ts';
import { authRateLimiter } from './helpers.ts';

const router = Router();
export { router as authRouter };

router.get('/api/v1/auth/status', (_req: Request, res: Response) => {
  const envConfigured = Boolean(process.env.ADMIN_PASSCODE?.trim());
  const claimedAdmin = store.findAdminClaimedUser();
  res.json({
    envPasscodeConfigured: envConfigured,
    adminClaimed: Boolean(claimedAdmin),
    setupRequired: !envConfigured && !claimedAdmin,
    sampleCenters: store.centers.map((c) => ({ center_id: c.center_id, center_name: c.center_name })),
    sampleTechnicians: store.technicians.map((t) => ({
      technician_id: t.technician_id,
      technician_name: t.technician_name,
      center_id: t.center_id,
    })),
  });
});

const setupAdminSchema = z.object({
  email: z.string().trim().email('กรุณากรอกอีเมลให้ถูกต้อง'),
  displayName: z.string().trim().min(2, 'กรุณากรอกชื่อผู้ดูแลระบบ').max(80),
  password: z.string().min(8, 'รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร').max(128),
});

router.post('/api/v1/auth/setup-admin', authRateLimiter, (req: Request, res: Response) => {
  const envConfigured = Boolean(process.env.ADMIN_PASSCODE?.trim());
  if (envConfigured) {
    res.status(409).json({
      errorCode: 'ADMIN_ENV_CONFIGURED',
      message: 'ระบบตั้งค่ารหัสผ่านผู้ดูแลระบบผ่าน Environment Variable แล้ว กรุณาใช้หน้าเข้าสู่ระบบ',
    });
    return;
  }
  if (store.findAdminClaimedUser()) {
    res.status(409).json({
      errorCode: 'ADMIN_ALREADY_CLAIMED',
      message: 'มีบัญชีผู้ดูแลระบบถูกตั้งค่าแล้ว กรุณาเข้าสู่ระบบด้วยรหัสผ่านที่ตั้งไว้',
    });
    return;
  }
  const parsed = setupAdminSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({
      errorCode: 'VALIDATION_FAILED',
      message: parsed.error.issues[0]?.message ?? 'ข้อมูลไม่ถูกต้อง',
      fieldErrors: parsed.error.flatten().fieldErrors,
    });
    return;
  }
  const email = parsed.data.email.toLowerCase();
  const user = {
    user_id: store.nextId('USR'),
    auth_subject: email,
    display_name: parsed.data.displayName,
    role: 'ADMIN' as const,
    password_hash: hashPassword(parsed.data.password),
    active: true,
    created_at: new Date().toISOString(),
    last_login_at: new Date().toISOString(),
  };
  store.users.push(user);
  store.persistIfEnabled();
  const session = sessionManager.issue(user);
  store.addLog({
    event_type: 'ADMIN_INITIALIZED',
    entity_type: 'System_User',
    entity_id: user.user_id,
    actor_type: 'ADMIN',
    actor_id: user.user_id,
    result: 'SUCCESS',
    correlation_id: req.correlationId,
  });
  res.status(201).json({
    token: session.token,
    user: {
      user_id: session.user_id,
      email: session.auth_subject,
      display_name: session.display_name,
      role: session.role,
      linked_entity_id: session.linked_entity_id,
      is_preview: session.is_preview,
    },
  });
});

const loginSchema = z.object({
  email: z.string().trim().min(1, 'กรุณากรอกอีเมลหรือชื่อผู้ใช้'),
  password: z.string().min(1, 'กรุณากรอกรหัสผ่าน'),
});

router.post('/api/v1/auth/login', authRateLimiter, (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ errorCode: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'ข้อมูลไม่ครบถ้วน' });
    return;
  }
  const subject = parsed.data.email.toLowerCase();
  const envPasscode = process.env.ADMIN_PASSCODE?.trim();

  // Env ADMIN_PASSCODE overrides any claimed admin fallback hash
  if (envPasscode && (subject === 'admin' || subject === 'admin@system.local' || subject.includes('@'))) {
    if (verifyEnvPasscode(parsed.data.password, envPasscode)) {
      const session = sessionManager.issue({
        user_id: 'USR-ADMIN-ENV',
        auth_subject: subject,
        display_name: 'ผู้ดูแลระบบ (Admin)',
        role: 'ADMIN',
      });
      res.json({
        token: session.token,
        user: {
          user_id: session.user_id,
          email: session.auth_subject,
          display_name: session.display_name,
          role: session.role,
          is_preview: false,
        },
      });
      return;
    }
  }

  const user = store.users.find((u) => u.auth_subject === subject && u.active);
  if (!user || !verifyPassword(parsed.data.password, user.password_hash)) {
    res.status(401).json({ errorCode: 'INVALID_CREDENTIALS', message: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง' });
    return;
  }
  user.last_login_at = new Date().toISOString();
  const session = sessionManager.issue(user);
  res.json({
    token: session.token,
    user: {
      user_id: session.user_id,
      email: session.auth_subject,
      display_name: session.display_name,
      role: session.role,
      linked_entity_id: session.linked_entity_id,
      is_preview: false,
    },
  });
});

const registerCustomerSchema = z.object({
  email: z.string().trim().email('รูปแบบอีเมลไม่ถูกต้อง'),
  password: z.string().min(8, 'รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร'),
  customerName: z.string().trim().min(2, 'กรุณากรอกชื่อ-นามสกุล หรือชื่อบริษัท'),
  customerType: z.enum(['INDIVIDUAL', 'COMPANY']).default('INDIVIDUAL'),
  phone: z.string().trim().regex(/^[0-9\-\s+]{9,15}$/, 'รูปแบบเบอร์โทรศัพท์ไม่ถูกต้อง'),
});

router.post('/api/v1/auth/register', authRateLimiter, (req: Request, res: Response) => {
  const parsed = registerCustomerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({
      errorCode: 'VALIDATION_FAILED',
      message: parsed.error.issues[0]?.message ?? 'ข้อมูลไม่ถูกต้อง',
      fieldErrors: parsed.error.flatten().fieldErrors,
    });
    return;
  }
  const email = parsed.data.email.toLowerCase();
  if (store.users.some((u) => u.auth_subject === email)) {
    res.status(409).json({ errorCode: 'EMAIL_EXISTS', message: 'อีเมลนี้ถูกลงทะเบียนไว้แล้ว' });
    return;
  }
  const customerId = store.nextId('CUS');
  store.customers.push({
    customer_id: customerId,
    customer_type: parsed.data.customerType,
    customer_name: parsed.data.customerName,
    company_name: parsed.data.customerType === 'COMPANY' ? parsed.data.customerName : undefined,
    phone: parsed.data.phone,
    email,
    created_at: new Date().toISOString(),
    status: 'ACTIVE',
  });
  const user = {
    user_id: store.nextId('USR'),
    auth_subject: email,
    display_name: parsed.data.customerName,
    role: 'CUSTOMER' as const,
    linked_entity_id: customerId,
    password_hash: hashPassword(parsed.data.password),
    active: true,
    created_at: new Date().toISOString(),
    last_login_at: new Date().toISOString(),
  };
  store.users.push(user);
  store.persistIfEnabled();
  const session = sessionManager.issue(user);
  res.status(201).json({
    token: session.token,
    user: {
      user_id: session.user_id,
      email: session.auth_subject,
      display_name: session.display_name,
      role: session.role,
      linked_entity_id: session.linked_entity_id,
      is_preview: false,
    },
  });
});

router.get('/api/v1/auth/me', requireAuth, (req: Request, res: Response) => {
  const s = req.authSession!;
  res.json({
    user: {
      user_id: s.user_id,
      email: s.auth_subject,
      display_name: s.display_name,
      role: s.role,
      linked_entity_id: s.linked_entity_id,
      is_preview: s.is_preview,
    },
  });
});

router.post('/api/v1/auth/logout', (req: Request, res: Response) => {
  const token = extractBearer(req);
  if (token) sessionManager.revoke(token);
  res.json({ ok: true });
});

// Allows an authenticated ADMIN to switch into a scoped Technician / Service Center / Customer preview session
const previewRoleSchema = z.object({
  role: z.enum(['ADMIN', 'SERVICE_CENTER', 'TECHNICIAN', 'CUSTOMER']),
  entityId: z.string().optional(),
});

router.post('/api/v1/auth/preview-role', requireAuth, (req: Request, res: Response) => {
  const current = req.authSession!;
  const isOriginAdmin = current.role === 'ADMIN' || Boolean(current.origin_admin_id);
  if (!isOriginAdmin) {
    res.status(403).json({ errorCode: 'FORBIDDEN', message: 'เฉพาะผู้ดูแลระบบที่สลับมุมมองทดสอบสิทธิ์ได้' });
    return;
  }
  const parsed = previewRoleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ errorCode: 'VALIDATION_FAILED', message: 'ข้อมูลมุมมองไม่ถูกต้อง' });
    return;
  }
  const adminId = current.origin_admin_id ?? current.user_id;
  let linkedEntityId: string | undefined;
  let displayName = 'ผู้ดูแลระบบ (Admin)';

  if (parsed.data.role === 'TECHNICIAN') {
    const tech =
      store.technicians.find((t) => t.technician_id === parsed.data.entityId) ?? store.technicians[0];
    linkedEntityId = tech.technician_id;
    displayName = `ช่าง: ${tech.technician_name}`;
  } else if (parsed.data.role === 'SERVICE_CENTER') {
    const center =
      store.centers.find((c) => c.center_id === parsed.data.entityId) ?? store.centers[0];
    linkedEntityId = center.center_id;
    displayName = center.center_name;
  } else if (parsed.data.role === 'CUSTOMER') {
    const cus =
      store.customers.find((c) => c.customer_id === parsed.data.entityId) ?? store.customers[0];
    linkedEntityId = cus.customer_id;
    displayName = cus.customer_name;
  }

  const nextSession = sessionManager.issue({
    user_id: parsed.data.role === 'ADMIN' ? adminId : `PREVIEW-${parsed.data.role}-${linkedEntityId ?? '0'}`,
    auth_subject: current.auth_subject,
    display_name: displayName,
    role: parsed.data.role,
    linked_entity_id: linkedEntityId,
    is_preview: parsed.data.role !== 'ADMIN',
    origin_admin_id: parsed.data.role === 'ADMIN' ? undefined : adminId,
  });
  res.json({
    token: nextSession.token,
    user: {
      user_id: nextSession.user_id,
      email: nextSession.auth_subject,
      display_name: nextSession.display_name,
      role: nextSession.role,
      linked_entity_id: nextSession.linked_entity_id,
      is_preview: nextSession.is_preview,
    },
  });
});
