/**
 * Full-Stack Express Server + Vite Dev Middleware (SRS-ITR-001 Backend API).
 * Binds to port 3000. All sensitive keys & credentials stay strictly server-side.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  maskEmail,
  maskPhone,
  resolveAreaName,
  THAI_AREAS,
  TimeSlotCode,
  Urgency,
} from './src/shared/srs.ts';
import type {
  JobStatus,
  RepairJobRecord,
  UserRole,
} from './src/shared/srs.ts';
import {
  attachOptionalAuth,
  extractBearer,
  hashPassword,
  requireAuth,
  requireRoles,
  sessionManager,
  verifyEnvPasscode,
  verifyPassword,
} from './server/auth.ts';
import { classifyJob, evaluateMatching } from './server/matching.ts';
import { PostgresPersistence } from './server/db.ts';
import { store } from './server/store.ts';
import {
  cancelJobAndReleaseSlot,
  declineAndAutoRetry,
  recheckNoMatchJobs,
  runAutoMatchAndAssign,
  scanExpiredResponseTimeouts,
} from './server/worker.ts';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT ?? 3000);
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

// Lightweight in-memory rate limiter for auth & public lookup endpoints
function createRateLimiter(maxRequests: number, windowMs: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const record = hits.get(key);
    if (!record || now >= record.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      if (hits.size > 5000) {
        for (const [k, v] of hits.entries()) {
          if (now >= v.resetAt) hits.delete(k);
        }
      }
      next();
      return;
    }
    if (record.count >= maxRequests) {
      res.status(429).json({
        errorCode: 'RATE_LIMITED',
        message: 'คำขอมากเกินไป กรุณารอสักครู่แล้วลองใหม่อีกครั้ง',
        correlationId: req.correlationId,
      });
      return;
    }
    record.count += 1;
    next();
  };
}

const authRateLimiter = createRateLimiter(20, 60_000);
const trackingRateLimiter = createRateLimiter(60, 60_000);

// Attach Correlation ID & basic security headers on every request
app.use((req: Request, res: Response, next: NextFunction) => {
  const corr =
    typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id'].length <= 64
      ? req.headers['x-correlation-id']
      : `cor-${crypto.randomBytes(6).toString('hex')}`;
  req.correlationId = corr;
  res.setHeader('X-Correlation-Id', corr);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Helper: sanitize CSV cell to prevent formula injection in exports
function csvCell(v: unknown): string {
  const s = String(v ?? '').replace(/\r?\n/g, ' ');
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

// Helper: decorate job view with center/tech names & customer summary (PDPA-aware)
function formatJobSummary(job: RepairJobRecord, role: UserRole) {
  const customer = store.customers.find((c) => c.customer_id === job.customer_id);
  const equipment = store.equipmentTypes.find((e) => e.equipment_type_id === job.equipment_type_id);
  const symptom = store.symptoms.find((s) => s.symptom_code === job.symptom_code);
  const assignments = store.assignments.filter((a) => a.job_id === job.job_id);
  const activeAsn = job.active_assignment_id
    ? assignments.find((a) => a.assignment_id === job.active_assignment_id) ?? null
    : null;
  const center = activeAsn ? store.centers.find((c) => c.center_id === activeAsn.center_id) : null;
  const tech = activeAsn ? store.technicians.find((t) => t.technician_id === activeAsn.technician_id) : null;

  // Hide full customer contact after COMPLETED for technician role (PDPA)
  const hidePii = role === 'TECHNICIAN' && job.job_status === 'COMPLETED';

  return {
    ...job,
    area_name: resolveAreaName(job.province_code, job.district_code, job.subdistrict_code),
    equipment_type_name: equipment?.equipment_type_name ?? job.equipment_type_id,
    symptom_label: symptom?.symptom_label ?? job.symptom_code,
    customer_name: customer?.customer_name ?? job.customer_id,
    customer_type: customer?.customer_type ?? 'INDIVIDUAL',
    customer_phone: hidePii ? maskPhone(customer?.phone) : customer?.phone ?? '-',
    customer_email: hidePii ? maskEmail(customer?.email) : customer?.email ?? '-',
    address_detail: hidePii ? 'ซ่อนข้อมูลหลังปิดงานตามนโยบาย PDPA' : job.address_detail,
    active_assignment: activeAsn
      ? {
          ...activeAsn,
          center_name: center?.center_name ?? activeAsn.center_id,
          technician_name: tech?.technician_name ?? activeAsn.technician_id,
        }
      : null,
    assignment_history: assignments.map((a) => ({
      ...a,
      center_name: store.centers.find((c) => c.center_id === a.center_id)?.center_name ?? a.center_id,
      technician_name: store.technicians.find((t) => t.technician_id === a.technician_id)?.technician_name ?? a.technician_id,
    })),
  };
}

// ---------- Health ----------
app.get('/api/v1/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    service: 'it-repair-dispatch-api',
    ruleVersion: store.getActiveRules().rule_version,
    persistenceMode: store.getPersistenceMode(),
    dataStore: store.getGoogleSheetsStatus(),
  });
});

// ---------- Auth & RBAC (SRS 3.2) ----------
app.get('/api/v1/auth/status', (_req: Request, res: Response) => {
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

app.post('/api/v1/auth/setup-admin', authRateLimiter, (req: Request, res: Response) => {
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

app.post('/api/v1/auth/login', authRateLimiter, (req: Request, res: Response) => {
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

app.post('/api/v1/auth/register', authRateLimiter, (req: Request, res: Response) => {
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

app.get('/api/v1/auth/me', requireAuth, (req: Request, res: Response) => {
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

app.post('/api/v1/auth/logout', (req: Request, res: Response) => {
  const token = extractBearer(req);
  if (token) sessionManager.revoke(token);
  res.json({ ok: true });
});

// Allows an authenticated ADMIN to switch into a scoped Technician / Service Center / Customer preview session
const previewRoleSchema = z.object({
  role: z.enum(['ADMIN', 'SERVICE_CENTER', 'TECHNICIAN', 'CUSTOMER']),
  entityId: z.string().optional(),
});

app.post('/api/v1/auth/preview-role', requireAuth, (req: Request, res: Response) => {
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

// ---------- Public Master Endpoints (SRS §9) ----------
app.get('/api/v1/master/equipment-types', (_req: Request, res: Response) => {
  res.json({ items: store.equipmentTypes.filter((e) => e.active) });
});

app.get('/api/v1/master/symptoms', (req: Request, res: Response) => {
  const eqId = typeof req.query.equipmentTypeId === 'string' ? req.query.equipmentTypeId : undefined;
  const items = store.symptoms.filter((s) => s.active && (!eqId || s.equipment_type_id === eqId));
  res.json({ items });
});

app.get('/api/v1/master/service-areas', (_req: Request, res: Response) => {
  const items = store.serviceAreas
    .filter((a) => a.active)
    .map((a) => ({
      ...a,
      center_name: store.centers.find((c) => c.center_id === a.center_id)?.center_name ?? a.center_id,
      area_name: resolveAreaName(a.province_code, a.district_code, a.subdistrict_code),
    }));
  res.json({ items });
});

app.get('/api/v1/master/thai-areas', (_req: Request, res: Response) => {
  res.json({ provinces: THAI_AREAS });
});

// ---------- Jobs & Auto Assignment (SRS §9) ----------
const createJobSchema = z.object({
  customerType: z.enum(['INDIVIDUAL', 'COMPANY']).default('INDIVIDUAL'),
  customerName: z.string().trim().min(2, 'กรุณากรอกชื่อผู้แจ้งหรือบริษัท').max(120),
  phone: z.string().trim().regex(/^[0-9\-\s+]{9,15}$/, 'รูปแบบเบอร์โทรศัพท์ไม่ถูกต้อง (9–15 หลัก)'),
  email: z.string().trim().email('รูปแบบอีเมลไม่ถูกต้อง').optional().or(z.literal('')),
  equipmentTypeId: z.string().trim().min(1, 'กรุณาเลือกประเภทอุปกรณ์'),
  brand: z.string().trim().max(60).optional(),
  model: z.string().trim().max(80).optional(),
  serialNo: z.string().trim().max(80).optional(),
  symptomCode: z.string().trim().min(1, 'กรุณาเลือกอาการเสียมาตรฐาน'),
  symptomDetail: z.string().trim().min(3, 'กรุณาระบุรายละเอียดอาการเสีย').max(1000),
  provinceCode: z.string().trim().min(2, 'กรุณาเลือกจังหวัด'),
  districtCode: z.string().trim().min(4, 'กรุณาเลือกอำเภอ/เขต'),
  subdistrictCode: z.string().trim().optional(),
  addressDetail: z.string().trim().min(5, 'กรุณากรอกสถานที่ให้บริการให้ชัดเจน').max(400),
  preferredDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'รูปแบบวันที่ไม่ถูกต้อง'),
  preferredTimeSlot: z.enum(['SLOT-AM', 'SLOT-PM', 'SLOT-EV']),
  alternateTimeSlots: z.array(z.enum(['SLOT-AM', 'SLOT-PM', 'SLOT-EV'])).default([]),
  urgency: z.enum(['NORMAL', 'URGENT', 'CRITICAL']).default('NORMAL'),
});

app.post('/api/v1/jobs', attachOptionalAuth, async (req: Request, res: Response) => {
  const idemHeader =
    typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
  const idempotencyKey = idemHeader || `idem-${crypto.randomBytes(8).toString('hex')}`;

  // Idempotency check (FR-018, TC-11)
  const existing = store.jobs.find((j) => j.idempotency_key === idempotencyKey);
  if (existing) {
    res.status(200).json({
      duplicate: true,
      jobId: existing.job_id,
      jobStatus: existing.job_status,
      createdAt: existing.created_at,
      trackingUrl: `/tracking/${existing.job_id}`,
      job: formatJobSummary(existing, req.authSession?.role ?? 'CUSTOMER'),
    });
    return;
  }

  const parsed = createJobSchema.safeParse(req.body);
  if (!parsed.success) {
    store.addLog({
      event_type: 'VALIDATION_FAILED',
      entity_type: 'Repair_Job',
      entity_id: 'PENDING',
      actor_type: req.authSession?.role ?? 'CUSTOMER',
      actor_id: req.authSession?.user_id ?? 'PUBLIC_INTAKE',
      result: 'FAILED',
      reason_code: 'SCHEMA_VALIDATION',
      correlation_id: req.correlationId,
      detail: { fields: Object.keys(parsed.error.flatten().fieldErrors) },
    });
    res.status(422).json({
      errorCode: 'VALIDATION_FAILED',
      message: parsed.error.issues[0]?.message ?? 'ข้อมูลไม่ครบถ้วนหรือไม่ถูกต้อง',
      fieldErrors: parsed.error.flatten().fieldErrors,
      correlationId: req.correlationId,
    });
    return;
  }

  const data = parsed.data;
  // Find or create customer record
  let customerId = req.authSession?.role === 'CUSTOMER' ? req.authSession.linked_entity_id : undefined;
  if (!customerId) {
    const existingCus = store.customers.find(
      (c) => c.phone.replace(/\D/g, '') === data.phone.replace(/\D/g, ''),
    );
    if (existingCus) {
      customerId = existingCus.customer_id;
    } else {
      customerId = store.nextId('CUS');
      store.customers.push({
        customer_id: customerId,
        customer_type: data.customerType,
        customer_name: data.customerName,
        company_name: data.customerType === 'COMPANY' ? data.customerName : undefined,
        phone: data.phone,
        email: data.email || undefined,
        created_at: new Date().toISOString(),
        status: 'ACTIVE',
      });
    }
  }

  const classification = classifyJob(
    data.equipmentTypeId,
    data.symptomCode,
    data.symptomDetail,
    store.equipmentTypes,
    store.symptoms,
  );

  const now = new Date().toISOString();
  const job: RepairJobRecord = {
    job_id: store.nextId('JOB'),
    idempotency_key: idempotencyKey,
    customer_id: customerId,
    equipment_type_id: data.equipmentTypeId,
    brand: data.brand || undefined,
    model: data.model || undefined,
    serial_no: data.serialNo || undefined,
    symptom_code: data.symptomCode,
    symptom_detail: data.symptomDetail,
    required_skill_codes: classification.requiredSkillCodes,
    province_code: data.provinceCode,
    district_code: data.districtCode,
    subdistrict_code: data.subdistrictCode || undefined,
    address_detail: data.addressDetail,
    preferred_date: data.preferredDate,
    preferred_time_slot: data.preferredTimeSlot as TimeSlotCode,
    alternate_time_slots: data.alternateTimeSlots as TimeSlotCode[],
    urgency: data.urgency as Urgency,
    job_status: classification.ok ? 'VALIDATED' : 'NEED_CUSTOMER_INFO',
    validation_errors: classification.ok ? undefined : [classification.reasonCode ?? 'SYMPTOM_AMBIGUOUS'],
    reason_codes: classification.ok ? undefined : [classification.reasonCode ?? 'SYMPTOM_AMBIGUOUS'],
    created_at: now,
    updated_at: now,
  };
  store.jobs.unshift(job);

  store.addLog({
    event_type: 'JOB_CREATED',
    entity_type: 'Repair_Job',
    entity_id: job.job_id,
    actor_type: req.authSession?.role ?? 'CUSTOMER',
    actor_id: customerId,
    result: 'SUCCESS',
    correlation_id: req.correlationId,
    detail: { customer_id: customerId, equipment_type_id: job.equipment_type_id, urgency: job.urgency },
  });

  if (!classification.ok) {
    store.addLog({
      event_type: 'VALIDATION_FAILED',
      entity_type: 'Repair_Job',
      entity_id: job.job_id,
      actor_type: 'SYSTEM',
      actor_id: 'CLASSIFIER',
      result: 'FAILED',
      reason_code: classification.reasonCode,
      correlation_id: req.correlationId,
    });
    res.status(201).json({
      duplicate: false,
      jobId: job.job_id,
      jobStatus: job.job_status,
      clarificationPrompt: classification.clarificationPrompt,
      createdAt: job.created_at,
      trackingUrl: `/tracking/${job.job_id}`,
      job: formatJobSummary(job, 'CUSTOMER'),
    });
    return;
  }

  // Trigger Automated Matching & Assignment immediately (no human-in-the-loop!)
  const dispatch = await runAutoMatchAndAssign(job.job_id, {
    actorType: 'SYSTEM',
    actorId: 'AUTO_DISPATCH',
    correlationId: req.correlationId,
  });

  res.status(201).json({
    duplicate: false,
    jobId: dispatch.job.job_id,
    jobStatus: dispatch.job.job_status,
    createdAt: dispatch.job.created_at,
    trackingUrl: `/tracking/${dispatch.job.job_id}`,
    job: formatJobSummary(dispatch.job, 'CUSTOMER'),
    matching: {
      rule_version: dispatch.evaluation.rule_version,
      min_match_score: dispatch.evaluation.min_match_score,
      selected: dispatch.evaluation.selected,
      ranked_count: dispatch.evaluation.ranked_eligible.length,
      summary_reason_codes: dispatch.evaluation.summary_reason_codes,
    },
  });
});

// Public PDPA-masked job tracking (SRS §9: GET /api/v1/jobs/{jobId}/tracking)
app.get('/api/v1/jobs/:jobId/tracking', trackingRateLimiter, (req: Request, res: Response) => {
  const jobId = String(req.params.jobId).trim().toUpperCase();
  const job = store.jobs.find((j) => j.job_id === jobId);
  if (!job) {
    res.status(404).json({ errorCode: 'JOB_NOT_FOUND', message: `ไม่พบใบงานรหัส ${jobId}` });
    return;
  }
  const customer = store.customers.find((c) => c.customer_id === job.customer_id);
  const equipment = store.equipmentTypes.find((e) => e.equipment_type_id === job.equipment_type_id);
  const symptom = store.symptoms.find((s) => s.symptom_code === job.symptom_code);
  const activeAsn = job.active_assignment_id
    ? store.assignments.find((a) => a.assignment_id === job.active_assignment_id)
    : null;
  const center = activeAsn ? store.centers.find((c) => c.center_id === activeAsn.center_id) : null;
  const tech = activeAsn ? store.technicians.find((t) => t.technician_id === activeAsn.technician_id) : null;
  const logs = store.systemLogs
    .filter((l) => l.entity_id === job.job_id || (activeAsn && l.entity_id === activeAsn.assignment_id))
    .slice(0, 12)
    .map((l) => ({
      event_type: l.event_type,
      event_time: l.event_time,
      result: l.result,
      reason_code: l.reason_code,
    }));
  const notifications = store.notificationLogs
    .filter((n) => n.job_id === job.job_id && n.recipient_type === 'CUSTOMER')
    .slice(0, 6);

  res.json({
    job_id: job.job_id,
    job_status: job.job_status,
    urgency: job.urgency,
    equipment_type_name: equipment?.equipment_type_name ?? job.equipment_type_id,
    brand: job.brand,
    model: job.model,
    symptom_code: job.symptom_code,
    symptom_label: symptom?.symptom_label ?? job.symptom_code,
    symptom_detail: job.symptom_detail,
    area_name: resolveAreaName(job.province_code, job.district_code, job.subdistrict_code),
    preferred_date: job.preferred_date,
    preferred_time_slot: job.preferred_time_slot,
    alternate_time_slots: job.alternate_time_slots,
    masked_phone: maskPhone(customer?.phone),
    masked_email: maskEmail(customer?.email),
    reason_codes: job.reason_codes ?? [],
    matched_rule_version: job.matched_rule_version,
    resolution_note: job.resolution_note,
    created_at: job.created_at,
    updated_at: job.updated_at,
    assignment: activeAsn
      ? {
          assignment_id: activeAsn.assignment_id,
          assignment_status: activeAsn.assignment_status,
          center_name: center?.center_name ?? activeAsn.center_id,
          technician_name: tech?.technician_name ?? activeAsn.technician_id,
          match_score: activeAsn.match_score,
          skill_score: activeAsn.skill_score,
          area_score: activeAsn.area_score,
          schedule_score: activeAsn.schedule_score,
          workload_score: activeAsn.workload_score,
          service_performance_score: activeAsn.service_performance_score,
          booked_date: activeAsn.booked_date,
          booked_slot_code: activeAsn.booked_slot_code,
          reason_codes: activeAsn.reason_codes,
          rule_version: activeAsn.rule_version,
          response_due_at: activeAsn.response_due_at,
        }
      : null,
    timeline: logs,
    notifications,
  });
});

// Update job info when NEED_CUSTOMER_INFO or WAITING_FOR_AVAILABILITY (re-runs automated matching)
const patchJobInfoSchema = z.object({
  symptomDetail: z.string().trim().min(5).max(1000).optional(),
  preferredDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  preferredTimeSlot: z.enum(['SLOT-AM', 'SLOT-PM', 'SLOT-EV']).optional(),
  alternateTimeSlots: z.array(z.enum(['SLOT-AM', 'SLOT-PM', 'SLOT-EV'])).optional(),
});

app.patch('/api/v1/jobs/:jobId', attachOptionalAuth, async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId).trim().toUpperCase();
  const job = store.jobs.find((j) => j.job_id === jobId);
  if (!job) {
    res.status(404).json({ errorCode: 'JOB_NOT_FOUND', message: 'ไม่พบใบงาน' });
    return;
  }
  if (!['NEED_CUSTOMER_INFO', 'WAITING_FOR_AVAILABILITY', 'NO_MATCH_AVAILABLE'].includes(job.job_status)) {
    res.status(409).json({
      errorCode: 'INVALID_JOB_STATE',
      message: 'แก้ไขข้อมูลคำขอได้เฉพาะสถานะรอข้อมูลเพิ่มเติม รอช่วงเวลาว่าง หรือยังไม่พบผู้ให้บริการ',
    });
    return;
  }
  const parsed = patchJobInfoSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'ข้อมูลไม่ถูกต้อง' });
    return;
  }
  if (parsed.data.symptomDetail) job.symptom_detail = parsed.data.symptomDetail;
  if (parsed.data.preferredDate) job.preferred_date = parsed.data.preferredDate;
  if (parsed.data.preferredTimeSlot) job.preferred_time_slot = parsed.data.preferredTimeSlot;
  if (parsed.data.alternateTimeSlots) job.alternate_time_slots = parsed.data.alternateTimeSlots;

  const cls = classifyJob(
    job.equipment_type_id,
    job.symptom_code,
    job.symptom_detail,
    store.equipmentTypes,
    store.symptoms,
  );
  if (!cls.ok) {
    job.job_status = 'NEED_CUSTOMER_INFO';
    job.validation_errors = [cls.reasonCode ?? 'SYMPTOM_AMBIGUOUS'];
    job.updated_at = new Date().toISOString();
    res.json({
      jobStatus: job.job_status,
      clarificationPrompt: cls.clarificationPrompt,
      job: formatJobSummary(job, 'CUSTOMER'),
    });
    return;
  }
  job.required_skill_codes = cls.requiredSkillCodes;
  job.validation_errors = undefined;
  job.job_status = 'VALIDATED';
  job.updated_at = new Date().toISOString();

  const dispatch = await runAutoMatchAndAssign(job.job_id, {
    actorType: req.authSession?.role ?? 'CUSTOMER',
    actorId: req.authSession?.user_id ?? 'CUSTOMER_UPDATE',
    correlationId: req.correlationId,
  });
  res.json({
    jobStatus: dispatch.job.job_status,
    job: formatJobSummary(dispatch.job, 'CUSTOMER'),
    matching: {
      rule_version: dispatch.evaluation.rule_version,
      selected: dispatch.evaluation.selected,
      summary_reason_codes: dispatch.evaluation.summary_reason_codes,
    },
  });
});

app.post('/api/v1/jobs/:jobId/cancel', requireAuth, async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId).trim().toUpperCase();
  const s = req.authSession!;
  const job = store.jobs.find((j) => j.job_id === jobId);
  if (!job) {
    res.status(404).json({ errorCode: 'JOB_NOT_FOUND', message: 'ไม่พบใบงาน' });
    return;
  }
  if (s.role !== 'ADMIN' && !(s.role === 'CUSTOMER' && job.customer_id === s.linked_entity_id)) {
    res.status(403).json({ errorCode: 'FORBIDDEN', message: 'ไม่มีสิทธิ์ยกเลิกใบงานนี้' });
    return;
  }
  try {
    const updated = await cancelJobAndReleaseSlot(jobId, s.role, s.user_id, req.correlationId);
    res.json({ job: formatJobSummary(updated, s.role) });
  } catch (err) {
    res.status(409).json({ errorCode: 'CANNOT_CANCEL', message: (err as Error).message });
  }
});

// Scoped Job Listing (SRS §9: GET /api/v1/jobs)
app.get('/api/v1/jobs', requireAuth, (req: Request, res: Response) => {
  const s = req.authSession!;
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
  const provinceFilter = typeof req.query.province === 'string' ? req.query.province.trim() : '';
  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20)));

  let list = store.jobs.slice();
  if (s.role === 'CUSTOMER') {
    list = list.filter((j) => j.customer_id === s.linked_entity_id);
  } else if (s.role === 'SERVICE_CENTER') {
    list = list.filter((j) => {
      const asn = j.active_assignment_id
        ? store.assignments.find((a) => a.assignment_id === j.active_assignment_id)
        : store.assignments.find((a) => a.job_id === j.job_id);
      return asn?.center_id === s.linked_entity_id;
    });
  } else if (s.role === 'TECHNICIAN') {
    list = list.filter((j) =>
      store.assignments.some(
        (a) => a.job_id === j.job_id && a.technician_id === s.linked_entity_id,
      ),
    );
  }

  if (statusFilter && statusFilter !== 'ALL') {
    list = list.filter((j) => j.job_status === statusFilter);
  }
  if (provinceFilter && provinceFilter !== 'ALL') {
    list = list.filter((j) => j.province_code === provinceFilter);
  }
  if (q) {
    list = list.filter((j) => {
      const cus = store.customers.find((c) => c.customer_id === j.customer_id);
      return (
        j.job_id.toLowerCase().includes(q) ||
        j.symptom_detail.toLowerCase().includes(q) ||
        (j.brand ?? '').toLowerCase().includes(q) ||
        (j.model ?? '').toLowerCase().includes(q) ||
        (cus?.customer_name ?? '').toLowerCase().includes(q)
      );
    });
  }

  const total = list.length;
  const paged = list.slice((page - 1) * limit, page * limit);
  res.json({
    total,
    page,
    limit,
    items: paged.map((j) => formatJobSummary(j, s.role)),
  });
});

app.get('/api/v1/jobs/:jobId', requireAuth, (req: Request, res: Response) => {
  const s = req.authSession!;
  const jobId = String(req.params.jobId).trim().toUpperCase();
  const job = store.jobs.find((j) => j.job_id === jobId);
  if (!job) {
    res.status(404).json({ errorCode: 'JOB_NOT_FOUND', message: 'ไม่พบใบงาน' });
    return;
  }
  if (s.role === 'CUSTOMER' && job.customer_id !== s.linked_entity_id) {
    res.status(403).json({ errorCode: 'FORBIDDEN', message: 'ไม่สามารถดูใบงานของลูกค้ารายอื่นได้' });
    return;
  }
  if (s.role === 'TECHNICIAN') {
    const owned = store.assignments.some(
      (a) => a.job_id === job.job_id && a.technician_id === s.linked_entity_id,
    );
    if (!owned) {
      res.status(403).json({ errorCode: 'FORBIDDEN', message: 'สามารถดูได้เฉพาะงานที่ได้รับมอบหมาย' });
      return;
    }
  }
  if (s.role === 'SERVICE_CENTER') {
    const owned = store.assignments.some(
      (a) => a.job_id === job.job_id && a.center_id === s.linked_entity_id,
    );
    if (!owned) {
      res.status(403).json({ errorCode: 'FORBIDDEN', message: 'สามารถดูได้เฉพาะงานของศูนย์บริการต้นสังกัด' });
      return;
    }
  }
  res.json({ job: formatJobSummary(job, s.role) });
});

// ---------- Technician Portal Endpoints (SRS §9) ----------
app.get(
  '/api/v1/technician/assignments',
  requireAuth,
  requireRoles('TECHNICIAN', 'SERVICE_CENTER', 'ADMIN'),
  (req: Request, res: Response) => {
    const s = req.authSession!;
    let list = store.assignments.slice();
    if (s.role === 'TECHNICIAN') {
      list = list.filter((a) => a.technician_id === s.linked_entity_id);
    } else if (s.role === 'SERVICE_CENTER') {
      list = list.filter((a) => a.center_id === s.linked_entity_id);
    }
    const items = list.map((a) => {
      const job = store.jobs.find((j) => j.job_id === a.job_id);
      const customer = job ? store.customers.find((c) => c.customer_id === job.customer_id) : null;
      const eq = job ? store.equipmentTypes.find((e) => e.equipment_type_id === job.equipment_type_id) : null;
      const sym = job ? store.symptoms.find((sm) => sm.symptom_code === job.symptom_code) : null;
      const center = store.centers.find((c) => c.center_id === a.center_id);
      const tech = store.technicians.find((t) => t.technician_id === a.technician_id);
      const hidePii = s.role === 'TECHNICIAN' && job?.job_status === 'COMPLETED';
      return {
        ...a,
        center_name: center?.center_name ?? a.center_id,
        technician_name: tech?.technician_name ?? a.technician_id,
        job: job
          ? {
              job_id: job.job_id,
              job_status: job.job_status,
              urgency: job.urgency,
              equipment_type_name: eq?.equipment_type_name ?? job.equipment_type_id,
              brand: job.brand,
              model: job.model,
              symptom_label: sym?.symptom_label ?? job.symptom_code,
              symptom_detail: job.symptom_detail,
              area_name: resolveAreaName(job.province_code, job.district_code, job.subdistrict_code),
              address_detail: hidePii ? 'ซ่อนข้อมูลหลังปิดงานตามนโยบาย PDPA' : job.address_detail,
              customer_name: customer?.customer_name ?? job.customer_id,
              customer_phone: hidePii ? maskPhone(customer?.phone) : customer?.phone ?? '-',
              resolution_note: job.resolution_note,
            }
          : null,
      };
    });
    res.json({ items });
  },
);

app.post(
  '/api/v1/technician/assignments/:assignmentId/accept',
  requireAuth,
  requireRoles('TECHNICIAN', 'ADMIN'),
  async (req: Request, res: Response) => {
    const s = req.authSession!;
    const asnId = String(req.params.assignmentId);
    const asn = store.assignments.find((a) => a.assignment_id === asnId);
    if (!asn) {
      res.status(404).json({ errorCode: 'ASSIGNMENT_NOT_FOUND', message: 'ไม่พบรายการมอบหมายงาน' });
      return;
    }
    if (s.role === 'TECHNICIAN' && asn.technician_id !== s.linked_entity_id) {
      res.status(403).json({ errorCode: 'FORBIDDEN', message: 'ไม่สามารถตอบรับงานของช่างท่านอื่นได้' });
      return;
    }
    if (asn.assignment_status !== 'ASSIGNED') {
      res.status(409).json({ errorCode: 'INVALID_STATE', message: 'รายการนี้ไม่ได้อยู่ในสถานะรอตอบรับ' });
      return;
    }
    const job = store.jobs.find((j) => j.job_id === asn.job_id);
    if (!job) {
      res.status(404).json({ errorCode: 'JOB_NOT_FOUND', message: 'ไม่พบใบงาน' });
      return;
    }
    asn.assignment_status = 'ACCEPTED';
    asn.accepted_at = new Date().toISOString();
    job.job_status = 'ACCEPTED';
    job.updated_at = asn.accepted_at;
    store.addLog({
      event_type: 'TECHNICIAN_ACCEPTED',
      entity_type: 'Job_Assignment',
      entity_id: asn.assignment_id,
      actor_type: s.role,
      actor_id: s.linked_entity_id ?? s.user_id,
      result: 'SUCCESS',
      correlation_id: req.correlationId,
      detail: { job_id: job.job_id },
    });
    store.addNotification({
      job_id: job.job_id,
      recipient_type: 'CUSTOMER',
      recipient_id: job.customer_id,
      channel: 'IN_APP',
      template_code: 'TECH_ACCEPTED',
      summary: `ช่างตอบรับงาน ${job.job_id} เรียบร้อยแล้ว กำลังเตรียมเข้าให้บริการตามนัดหมาย`,
    });
    res.json({ assignment: asn, job: formatJobSummary(job, s.role) });
  },
);

const declineSchema = z.object({
  reasonCode: z.string().trim().min(2, 'กรุณาระบุเหตุผลการปฏิเสธ'),
  note: z.string().trim().max(300).optional(),
});

app.post(
  '/api/v1/technician/assignments/:assignmentId/decline',
  requireAuth,
  requireRoles('TECHNICIAN', 'ADMIN'),
  async (req: Request, res: Response) => {
    const s = req.authSession!;
    const asnId = String(req.params.assignmentId);
    const asn = store.assignments.find((a) => a.assignment_id === asnId);
    if (!asn) {
      res.status(404).json({ errorCode: 'ASSIGNMENT_NOT_FOUND', message: 'ไม่พบรายการมอบหมายงาน' });
      return;
    }
    if (s.role === 'TECHNICIAN' && asn.technician_id !== s.linked_entity_id) {
      res.status(403).json({ errorCode: 'FORBIDDEN', message: 'ไม่สามารถปฏิเสธงานของช่างท่านอื่นได้' });
      return;
    }
    const parsed = declineSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'กรุณาระบุเหตุผล' });
      return;
    }
    try {
      const retryOutcome = await declineAndAutoRetry(
        asnId,
        parsed.data.reasonCode,
        parsed.data.note,
        s.role,
        s.linked_entity_id ?? s.user_id,
        req.correlationId,
      );
      res.json({
        retried: true,
        nextJobStatus: retryOutcome.job.job_status,
        nextAssignment: retryOutcome.assignment,
        evaluation: {
          ranked_count: retryOutcome.evaluation.ranked_eligible.length,
          selected_technician_name: retryOutcome.evaluation.selected?.technician_name ?? null,
          summary_reason_codes: retryOutcome.evaluation.summary_reason_codes,
        },
      });
    } catch (err) {
      res.status(409).json({ errorCode: 'INVALID_STATE', message: (err as Error).message });
    }
  },
);

const statusUpdateSchema = z.object({
  status: z.enum(['IN_PROGRESS', 'COMPLETED']),
  resolutionNote: z.string().trim().max(600).optional(),
});

app.patch(
  '/api/v1/technician/assignments/:assignmentId/status',
  requireAuth,
  requireRoles('TECHNICIAN', 'ADMIN'),
  (req: Request, res: Response) => {
    const s = req.authSession!;
    const asnId = String(req.params.assignmentId);
    const asn = store.assignments.find((a) => a.assignment_id === asnId);
    if (!asn) {
      res.status(404).json({ errorCode: 'ASSIGNMENT_NOT_FOUND', message: 'ไม่พบรายการมอบหมายงาน' });
      return;
    }
    if (s.role === 'TECHNICIAN' && asn.technician_id !== s.linked_entity_id) {
      res.status(403).json({ errorCode: 'FORBIDDEN', message: 'ไม่มีสิทธิ์อัปเดตงานนี้' });
      return;
    }
    const parsed = statusUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: 'สถานะที่ส่งมาไม่ถูกต้อง' });
      return;
    }
    const job = store.jobs.find((j) => j.job_id === asn.job_id);
    if (!job) {
      res.status(404).json({ errorCode: 'JOB_NOT_FOUND', message: 'ไม่พบใบงาน' });
      return;
    }
    const nextStatus = parsed.data.status;
    if (nextStatus === 'IN_PROGRESS' && job.job_status !== 'ACCEPTED') {
      res.status(409).json({ errorCode: 'INVALID_STATE', message: 'ต้องตอบรับงานก่อนเริ่มดำเนินการ' });
      return;
    }
    if (nextStatus === 'COMPLETED' && job.job_status !== 'IN_PROGRESS' && job.job_status !== 'ACCEPTED') {
      res.status(409).json({ errorCode: 'INVALID_STATE', message: 'ไม่สามารถปิดงานจากสถานะปัจจุบันได้' });
      return;
    }

    const prevStatus = job.job_status;
    job.job_status = nextStatus;
    job.updated_at = new Date().toISOString();
    if (nextStatus === 'COMPLETED') {
      asn.assignment_status = 'COMPLETED';
      asn.completed_at = job.updated_at;
      job.resolution_note = parsed.data.resolutionNote || 'ดำเนินการตรวจสอบและแก้ไขเรียบร้อยแล้ว';
      const tech = store.technicians.find((t) => t.technician_id === asn.technician_id);
      if (tech) tech.quality_sample_count += 1;
    }
    store.addLog({
      event_type: 'JOB_STATUS_CHANGED',
      entity_type: 'Repair_Job',
      entity_id: job.job_id,
      actor_type: s.role,
      actor_id: s.linked_entity_id ?? s.user_id,
      result: 'SUCCESS',
      correlation_id: req.correlationId,
      detail: { from: prevStatus, to: nextStatus, assignment_id: asn.assignment_id },
    });
    res.json({ assignment: asn, job: formatJobSummary(job, s.role) });
  },
);

// ---------- Service Center Overview & Schedule Management ----------
app.get(
  '/api/v1/center/overview',
  requireAuth,
  requireRoles('SERVICE_CENTER', 'ADMIN'),
  (req: Request, res: Response) => {
    const s = req.authSession!;
    const centerId =
      s.role === 'SERVICE_CENTER'
        ? s.linked_entity_id
        : typeof req.query.centerId === 'string'
          ? req.query.centerId
          : store.centers[0]?.center_id;
    const center = store.centers.find((c) => c.center_id === centerId);
    if (!center) {
      res.status(404).json({ errorCode: 'CENTER_NOT_FOUND', message: 'ไม่พบศูนย์บริการ' });
      return;
    }
    const activeByTech = store.getActiveJobsCountByTech();
    const technicians = store.technicians
      .filter((t) => t.center_id === center.center_id)
      .map((t) => ({
        ...t,
        active_jobs: activeByTech[t.technician_id] ?? 0,
        skills: store.technicianSkills.filter((ts) => ts.technician_id === t.technician_id && ts.active),
      }));
    const techIds = new Set(technicians.map((t) => t.technician_id));
    const schedules = store.schedules.filter((sc) => techIds.has(sc.technician_id));
    const areas = store.serviceAreas
      .filter((a) => a.center_id === center.center_id)
      .map((a) => ({ ...a, area_name: resolveAreaName(a.province_code, a.district_code, a.subdistrict_code) }));

    res.json({ center, technicians, schedules, areas });
  },
);

const patchScheduleSchema = z.object({
  availability_status: z.enum(['AVAILABLE', 'FULL', 'BLOCKED', 'OFF']).optional(),
  capacity: z.number().int().min(1).max(6).optional(),
});

app.patch(
  '/api/v1/center/schedules/:scheduleId',
  requireAuth,
  requireRoles('SERVICE_CENTER', 'ADMIN'),
  async (req: Request, res: Response) => {
    const s = req.authSession!;
    const scheduleId = String(req.params.scheduleId);
    const sc = store.schedules.find((item) => item.schedule_id === scheduleId);
    if (!sc) {
      res.status(404).json({ errorCode: 'SCHEDULE_NOT_FOUND', message: 'ไม่พบช่วงเวลาทำงาน' });
      return;
    }
    if (s.role === 'SERVICE_CENTER') {
      const tech = store.technicians.find((t) => t.technician_id === sc.technician_id);
      if (tech?.center_id !== s.linked_entity_id) {
        res.status(403).json({ errorCode: 'FORBIDDEN', message: 'แก้ไขได้เฉพาะตารางเวลาของช่างในสังกัด' });
        return;
      }
    }
    const parsed = patchScheduleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: 'ข้อมูลตารางเวลาไม่ถูกต้อง' });
      return;
    }
    if (parsed.data.capacity !== undefined) {
      sc.capacity = Math.max(sc.booked_count, parsed.data.capacity);
    }
    if (parsed.data.availability_status) {
      sc.availability_status = parsed.data.availability_status;
    }
    sc.updated_at = new Date().toISOString();

    const recheck = await recheckNoMatchJobs('SCHEDULE_UPDATED', s.role, s.user_id, req.correlationId);
    res.json({ schedule: sc, recheck });
  },
);

// ---------- Admin Dashboard, Master Data, Rules Versioning, Simulator & Logs ----------
app.get('/api/v1/admin/dashboard', requireAuth, requireRoles('ADMIN'), (_req: Request, res: Response) => {
  const jobs = store.jobs;
  const totalJobs = jobs.length;
  const statusCounts: Record<string, number> = {};
  for (const j of jobs) {
    statusCounts[j.job_status] = (statusCounts[j.job_status] ?? 0) + 1;
  }

  // SRS §12.1 Auto-Match Rate: only eligible validated jobs inside supported area/equipment
  const eligibleStatuses = new Set(['ASSIGNED', 'ACCEPTED', 'IN_PROGRESS', 'COMPLETED', 'WAITING_FOR_AVAILABILITY']);
  const eligibleJobs = jobs.filter(
    (j) =>
      eligibleStatuses.has(j.job_status) ||
      (j.job_status === 'NO_MATCH_AVAILABLE' && !(j.reason_codes ?? []).includes('OUT_OF_AREA')),
  );
  const matchedEligible = eligibleJobs.filter((j) =>
    ['ASSIGNED', 'ACCEPTED', 'IN_PROGRESS', 'COMPLETED'].includes(j.job_status),
  );
  const autoMatchRate =
    eligibleJobs.length > 0 ? Number(((matchedEligible.length / eligibleJobs.length) * 100).toFixed(1)) : 100;

  const firstAttemptSuccess = store.assignments.filter((a) => a.retry_count === 0 && a.assignment_status !== 'DECLINED').length;
  const totalAssignments = store.assignments.length;
  const firstTimeSuccessRate =
    totalAssignments > 0 ? Number(((firstAttemptSuccess / totalAssignments) * 100).toFixed(1)) : 100;

  // Duplicate active assignment check (KPI target = 0)
  const activePerJob = new Map<string, number>();
  for (const a of store.assignments) {
    if (a.assignment_status === 'ASSIGNED' || a.assignment_status === 'ACCEPTED') {
      activePerJob.set(a.job_id, (activePerJob.get(a.job_id) ?? 0) + 1);
    }
  }
  let duplicateAssignments = 0;
  for (const count of activePerJob.values()) {
    if (count > 1) duplicateAssignments += 1;
  }

  const activeByTech = store.getActiveJobsCountByTech();
  const centerStats = store.centers.map((c) => {
    const techs = store.technicians.filter((t) => t.center_id === c.center_id);
    const activeJobs = techs.reduce((sum, t) => sum + (activeByTech[t.technician_id] ?? 0), 0);
    const capacity = techs.reduce((sum, t) => sum + t.max_active_jobs, 0);
    const assignedTotal = store.assignments.filter((a) => a.center_id === c.center_id).length;
    return {
      center_id: c.center_id,
      center_name: c.center_name,
      status: c.status,
      tech_count: techs.length,
      active_jobs: activeJobs,
      capacity,
      assigned_total: assignedTotal,
    };
  });

  const provinceCounts = new Map<string, number>();
  for (const j of jobs) {
    const name = resolveAreaName(j.province_code);
    provinceCounts.set(name, (provinceCounts.get(name) ?? 0) + 1);
  }

  res.json({
    kpi: {
      total_jobs: totalJobs,
      active_jobs: (statusCounts.ASSIGNED ?? 0) + (statusCounts.ACCEPTED ?? 0) + (statusCounts.IN_PROGRESS ?? 0),
      completed_jobs: statusCounts.COMPLETED ?? 0,
      exceptions_count:
        (statusCounts.NO_MATCH_AVAILABLE ?? 0) +
        (statusCounts.WAITING_FOR_AVAILABILITY ?? 0) +
        (statusCounts.AUTO_RETRY ?? 0) +
        (statusCounts.NEED_CUSTOMER_INFO ?? 0),
      auto_match_rate: autoMatchRate,
      first_time_success_rate: firstTimeSuccessRate,
      manual_matching_rate: 0,
      duplicate_assignments: duplicateAssignments,
      avg_match_score:
        store.assignments.length > 0
          ? Number((store.assignments.reduce((s, a) => s + a.match_score, 0) / store.assignments.length).toFixed(1))
          : 0,
    },
    status_distribution: Object.entries(statusCounts).map(([status, count]) => ({ status, count })),
    province_distribution: Array.from(provinceCounts.entries()).map(([province, count]) => ({ province, count })),
    center_stats: centerStats,
    active_rule_version: store.getActiveRules().rule_version,
    data_store: store.getGoogleSheetsStatus(),
  });
});

app.get('/api/v1/admin/master', requireAuth, requireRoles('ADMIN'), (_req: Request, res: Response) => {
  const activeByTech = store.getActiveJobsCountByTech();
  res.json({
    centers: store.centers,
    technicians: store.technicians.map((t) => ({
      ...t,
      active_jobs: activeByTech[t.technician_id] ?? 0,
      center_name: store.centers.find((c) => c.center_id === t.center_id)?.center_name ?? t.center_id,
      skills: store.technicianSkills.filter((ts) => ts.technician_id === t.technician_id && ts.active),
    })),
    serviceAreas: store.serviceAreas.map((a) => ({
      ...a,
      center_name: store.centers.find((c) => c.center_id === a.center_id)?.center_name ?? a.center_id,
      area_name: resolveAreaName(a.province_code, a.district_code, a.subdistrict_code),
    })),
    equipmentTypes: store.equipmentTypes,
    symptoms: store.symptoms,
    skills: store.skills,
    activeRules: store.getActiveRules(),
    ruleHistory: store.ruleHistory,
    dataStore: store.getGoogleSheetsStatus(),
  });
});

const centerSchema = z.object({
  center_name: z.string().trim().min(2).max(120),
  contact_phone: z.string().trim().min(8).max(20),
  province_code: z.string().trim().min(2),
  district_code: z.string().trim().min(4),
  address: z.string().trim().min(5).max(300),
  supported_equipment_types: z.array(z.string()).min(1),
  status: z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED']).default('ACTIVE'),
});

app.post('/api/v1/admin/centers', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
  const parsed = centerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'ข้อมูลไม่ถูกต้อง' });
    return;
  }
  const center = {
    center_id: store.nextId('CTR'),
    ...parsed.data,
    created_at: new Date().toISOString(),
  };
  store.centers.push(center);
  store.addLog({
    event_type: 'MASTER_DATA_CHANGED',
    entity_type: 'Service_Center',
    entity_id: center.center_id,
    actor_type: 'ADMIN',
    actor_id: req.authSession!.user_id,
    result: 'SUCCESS',
    correlation_id: req.correlationId,
    detail: { action: 'CREATE', center_name: center.center_name },
  });
  const recheck = await recheckNoMatchJobs('CENTER_CREATED', 'ADMIN', req.authSession!.user_id, req.correlationId);
  res.status(201).json({ center, recheck });
});

app.patch('/api/v1/admin/centers/:centerId', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
  const center = store.centers.find((c) => c.center_id === req.params.centerId);
  if (!center) {
    res.status(404).json({ errorCode: 'CENTER_NOT_FOUND', message: 'ไม่พบศูนย์บริการ' });
    return;
  }
  const parsed = centerSchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: 'ข้อมูลไม่ถูกต้อง' });
    return;
  }
  Object.assign(center, parsed.data);
  store.addLog({
    event_type: 'MASTER_DATA_CHANGED',
    entity_type: 'Service_Center',
    entity_id: center.center_id,
    actor_type: 'ADMIN',
    actor_id: req.authSession!.user_id,
    result: 'SUCCESS',
    correlation_id: req.correlationId,
    detail: { action: 'UPDATE', status: center.status },
  });
  const recheck = await recheckNoMatchJobs('CENTER_UPDATED', 'ADMIN', req.authSession!.user_id, req.correlationId);
  res.json({ center, recheck });
});

const createTechSchema = z.object({
  center_id: z.string().trim().min(1),
  technician_name: z.string().trim().min(2).max(100),
  phone: z.string().trim().min(8).max(20),
  max_active_jobs: z.number().int().min(1).max(10).default(3),
  status: z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED', 'ON_LEAVE']).default('ACTIVE'),
  skill_codes: z.array(z.string()).default(['SK-LAPTOP-HW']),
});

app.post('/api/v1/admin/technicians', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
  const parsed = createTechSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'ข้อมูลช่างไม่ถูกต้อง' });
    return;
  }
  const techId = store.nextId('TEC');
  const tech = {
    technician_id: techId,
    center_id: parsed.data.center_id,
    technician_name: parsed.data.technician_name,
    phone: parsed.data.phone,
    max_active_jobs: parsed.data.max_active_jobs,
    status: parsed.data.status,
    service_quality_score: 80,
    quality_sample_count: 0,
  };
  store.technicians.push(tech);
  for (const code of parsed.data.skill_codes) {
    const skillMeta = store.skills.find((s) => s.skill_code === code);
    store.technicianSkills.push({
      technician_skill_id: store.nextId('TSK'),
      technician_id: techId,
      skill_code: code,
      skill_level: Math.max(3, skillMeta?.minimum_skill_level ?? 3),
      certified: true,
      active: true,
    });
  }
  // Generate 4 days of available slots
  const today = new Date();
  for (let i = 0; i < 4; i++) {
    const d = new Date(today.getTime());
    d.setDate(d.getDate() + i);
    const dateStr = d.toISOString().slice(0, 10);
    for (const s of [
      { code: 'SLOT-AM' as const, start: '09:00', end: '12:00' },
      { code: 'SLOT-PM' as const, start: '13:00', end: '16:30' },
      { code: 'SLOT-EV' as const, start: '17:00', end: '19:30' },
    ]) {
      store.schedules.push({
        schedule_id: store.nextId('SCH'),
        technician_id: techId,
        work_date: dateStr,
        slot_code: s.code,
        slot_start: s.start,
        slot_end: s.end,
        capacity: 2,
        booked_count: 0,
        availability_status: 'AVAILABLE',
        updated_at: new Date().toISOString(),
      });
    }
  }
  store.addLog({
    event_type: 'MASTER_DATA_CHANGED',
    entity_type: 'Technician',
    entity_id: tech.technician_id,
    actor_type: 'ADMIN',
    actor_id: req.authSession!.user_id,
    result: 'SUCCESS',
    correlation_id: req.correlationId,
    detail: { action: 'CREATE', skills: parsed.data.skill_codes },
  });
  const recheck = await recheckNoMatchJobs('TECH_CREATED', 'ADMIN', req.authSession!.user_id, req.correlationId);
  res.status(201).json({ technician: tech, recheck });
});

app.patch('/api/v1/admin/technicians/:techId', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
  const tech = store.technicians.find((t) => t.technician_id === req.params.techId);
  if (!tech) {
    res.status(404).json({ errorCode: 'TECH_NOT_FOUND', message: 'ไม่พบข้อมูลช่าง' });
    return;
  }
  const patchSchema = z.object({
    status: z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED', 'ON_LEAVE']).optional(),
    max_active_jobs: z.number().int().min(1).max(10).optional(),
  });
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: 'ข้อมูลไม่ถูกต้อง' });
    return;
  }
  Object.assign(tech, parsed.data);
  store.addLog({
    event_type: 'MASTER_DATA_CHANGED',
    entity_type: 'Technician',
    entity_id: tech.technician_id,
    actor_type: 'ADMIN',
    actor_id: req.authSession!.user_id,
    result: 'SUCCESS',
    correlation_id: req.correlationId,
    detail: parsed.data,
  });
  const recheck = await recheckNoMatchJobs('TECH_UPDATED', 'ADMIN', req.authSession!.user_id, req.correlationId);
  res.json({ technician: tech, recheck });
});

const areaSchema = z.object({
  center_id: z.string().trim().min(1),
  province_code: z.string().trim().min(2),
  district_code: z.string().trim().optional(),
  subdistrict_code: z.string().trim().optional(),
  area_priority: z.number().int().min(1).max(10).default(1),
  active: z.boolean().default(true),
});

app.post('/api/v1/admin/service-areas', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
  const parsed = areaSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: 'ข้อมูลพื้นที่บริการไม่ถูกต้อง' });
    return;
  }
  const area = {
    service_area_id: store.nextId('SA'),
    center_id: parsed.data.center_id,
    province_code: parsed.data.province_code,
    district_code: parsed.data.district_code || undefined,
    subdistrict_code: parsed.data.subdistrict_code || undefined,
    area_priority: parsed.data.area_priority,
    active: parsed.data.active,
  };
  store.serviceAreas.push(area);
  store.addLog({
    event_type: 'MASTER_DATA_CHANGED',
    entity_type: 'Service_Area',
    entity_id: area.service_area_id,
    actor_type: 'ADMIN',
    actor_id: req.authSession!.user_id,
    result: 'SUCCESS',
    correlation_id: req.correlationId,
    detail: { action: 'CREATE', area_name: resolveAreaName(area.province_code, area.district_code, area.subdistrict_code) },
  });
  const recheck = await recheckNoMatchJobs('SERVICE_AREA_ADDED', 'ADMIN', req.authSession!.user_id, req.correlationId);
  res.status(201).json({
    area: {
      ...area,
      area_name: resolveAreaName(area.province_code, area.district_code, area.subdistrict_code),
      center_name: store.centers.find((c) => c.center_id === area.center_id)?.center_name ?? area.center_id,
    },
    recheck,
  });
});

app.patch('/api/v1/admin/service-areas/:areaId', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
  const area = store.serviceAreas.find((a) => a.service_area_id === req.params.areaId);
  if (!area) {
    res.status(404).json({ errorCode: 'AREA_NOT_FOUND', message: 'ไม่พบพื้นที่บริการ' });
    return;
  }
  const active = typeof req.body?.active === 'boolean' ? req.body.active : undefined;
  if (active !== undefined) area.active = active;
  store.addLog({
    event_type: 'MASTER_DATA_CHANGED',
    entity_type: 'Service_Area',
    entity_id: area.service_area_id,
    actor_type: 'ADMIN',
    actor_id: req.authSession!.user_id,
    result: 'SUCCESS',
    correlation_id: req.correlationId,
    detail: { active: area.active },
  });
  const recheck = await recheckNoMatchJobs('SERVICE_AREA_TOGGLED', 'ADMIN', req.authSession!.user_id, req.correlationId);
  res.json({ area, recheck });
});

// Matching Rules Versioning (FR-030, TC-15)
const updateRuleSchema = z.object({
  weights: z.object({
    skill_fit: z.number().min(0).max(100),
    area_fit: z.number().min(0).max(100),
    schedule_fit: z.number().min(0).max(100),
    workload_balance: z.number().min(0).max(100),
    service_performance: z.number().min(0).max(100),
  }),
  min_match_score: z.number().min(40).max(95),
  neutral_quality_score: z.number().min(40).max(95).default(75),
  response_timeout_minutes: z.number().int().min(5).max(120).default(30),
  max_candidate_attempts: z.number().int().min(1).max(6).default(3),
  change_note: z.string().trim().min(3, 'กรุณาระบุเหตุผลการแก้ไขกฎ').max(250),
});

app.patch('/api/v1/admin/matching-rules', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
  const parsed = updateRuleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'ค่ากฎไม่ถูกต้อง' });
    return;
  }
  const w = parsed.data.weights;
  const totalWeight = w.skill_fit + w.area_fit + w.schedule_fit + w.workload_balance + w.service_performance;
  if (totalWeight !== 100) {
    res.status(422).json({
      errorCode: 'WEIGHT_SUM_INVALID',
      message: `ผลรวมน้ำหนักคะแนนต้องเท่ากับ 100% (ปัจจุบัน ${totalWeight}%)`,
    });
    return;
  }
  const current = store.getActiveRules();
  const [major, minor, patch] = current.rule_version.split('.').map(Number);
  const nextVersion = `${major || 1}.${(minor ?? 0) + 1}.${patch ?? 0}`;
  const newRule = {
    rule_version: nextVersion,
    weights: w,
    min_match_score: parsed.data.min_match_score,
    neutral_quality_score: parsed.data.neutral_quality_score,
    min_quality_samples: current.min_quality_samples,
    response_timeout_minutes: parsed.data.response_timeout_minutes,
    max_candidate_attempts: parsed.data.max_candidate_attempts,
    max_technical_retries: current.max_technical_retries,
    no_match_recheck_minutes: current.no_match_recheck_minutes,
    effective_from: new Date().toISOString(),
    updated_by: req.authSession!.display_name,
    change_note: parsed.data.change_note,
  };
  store.ruleHistory.unshift(newRule);

  store.addLog({
    event_type: 'MATCHING_RULE_CHANGED',
    entity_type: 'Matching_Rules',
    entity_id: nextVersion,
    actor_type: 'ADMIN',
    actor_id: req.authSession!.user_id,
    result: 'SUCCESS',
    correlation_id: req.correlationId,
    detail: {
      previous_version: current.rule_version,
      new_version: nextVersion,
      min_match_score: newRule.min_match_score,
      weights: newRule.weights,
      change_note: newRule.change_note,
    },
  });

  const recheck = await recheckNoMatchJobs(`RULE_${nextVersion}`, 'ADMIN', req.authSession!.user_id, req.correlationId);
  res.json({ activeRules: newRule, ruleHistory: store.ruleHistory, recheck });
});

// Dry-run Matching Simulator (does NOT mutate jobs or create assignments!)
const simulateSchema = z.object({
  equipmentTypeId: z.string().trim().min(1),
  symptomCode: z.string().trim().min(1),
  provinceCode: z.string().trim().min(2),
  districtCode: z.string().trim().min(4),
  subdistrictCode: z.string().trim().optional(),
  preferredDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  preferredTimeSlot: z.enum(['SLOT-AM', 'SLOT-PM', 'SLOT-EV']),
  alternateTimeSlots: z.array(z.enum(['SLOT-AM', 'SLOT-PM', 'SLOT-EV'])).default([]),
});

app.post('/api/v1/admin/matching/simulate', requireAuth, requireRoles('ADMIN'), (req: Request, res: Response) => {
  const parsed = simulateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({ errorCode: 'VALIDATION_FAILED', message: 'ข้อมูลจำลองไม่ครบถ้วน' });
    return;
  }
  const cls = classifyJob(
    parsed.data.equipmentTypeId,
    parsed.data.symptomCode,
    'การทดสอบจำลองกฎจับคู่จากหน้าผู้ดูแลระบบ',
    store.equipmentTypes,
    store.symptoms,
  );
  const evaluation = evaluateMatching(
    {
      equipment_type_id: parsed.data.equipmentTypeId,
      required_skill_codes: cls.requiredSkillCodes,
      province_code: parsed.data.provinceCode,
      district_code: parsed.data.districtCode,
      subdistrict_code: parsed.data.subdistrictCode,
      preferred_date: parsed.data.preferredDate,
      preferred_time_slot: parsed.data.preferredTimeSlot,
      alternate_time_slots: parsed.data.alternateTimeSlots,
      job_status: 'VALIDATED' as JobStatus,
    },
    store.buildMatchingDataset(),
  );
  res.json({ required_skill_codes: cls.requiredSkillCodes, evaluation });
});

// Automatic Exception Recheck (strictly NO manual technician picking per SRS §5.3)
app.post('/api/v1/admin/exceptions/recheck', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
  const out = await recheckNoMatchJobs('MANUAL_TRIGGER_RECHECK', 'ADMIN', req.authSession!.user_id, req.correlationId);
  res.json(out);
});

app.get('/api/v1/admin/logs', requireAuth, requireRoles('ADMIN'), (req: Request, res: Response) => {
  const eventType = typeof req.query.eventType === 'string' ? req.query.eventType.trim() : '';
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  let logs = store.systemLogs.slice();
  if (eventType && eventType !== 'ALL') {
    logs = logs.filter((l) => l.event_type === eventType);
  }
  if (q) {
    logs = logs.filter(
      (l) =>
        l.entity_id.toLowerCase().includes(q) ||
        l.event_type.toLowerCase().includes(q) ||
        (l.reason_code ?? '').toLowerCase().includes(q) ||
        l.correlation_id.toLowerCase().includes(q),
    );
  }
  res.json({
    systemLogs: logs.slice(0, 120),
    notificationLogs: store.notificationLogs.slice(0, 60),
  });
});

// Daily Backup Export (FR-029 & §11.3)
app.get('/api/v1/admin/export', requireAuth, requireRoles('ADMIN'), (req: Request, res: Response) => {
  const format = req.query.format === 'csv' ? 'csv' : 'json';
  if (format === 'csv') {
    const headers = [
      'job_id',
      'job_status',
      'urgency',
      'equipment_type_id',
      'symptom_code',
      'area_name',
      'preferred_date',
      'preferred_time_slot',
      'active_assignment_id',
      'matched_rule_version',
      'created_at',
    ];
    const rows = store.jobs.map((j) =>
      [
        j.job_id,
        j.job_status,
        j.urgency,
        j.equipment_type_id,
        j.symptom_code,
        resolveAreaName(j.province_code, j.district_code, j.subdistrict_code),
        j.preferred_date,
        j.preferred_time_slot,
        j.active_assignment_id ?? '',
        j.matched_rule_version ?? '',
        j.created_at,
      ]
        .map(csvCell)
        .join(','),
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="repair-jobs-backup.csv"');
    res.send(`\uFEFF${headers.join(',')}\n${rows.join('\n')}`);
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="it-dispatch-backup.json"');
  res.json(store.exportSnapshot());
});

// Safe API 404 & Error Handler
app.use('/api', (req: Request, res: Response) => {
  res.status(404).json({
    errorCode: 'ENDPOINT_NOT_FOUND',
    message: `ไม่พบ Endpoint ${req.method} ${req.path}`,
    correlationId: req.correlationId,
  });
});

app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
  console.error(`[${req.correlationId}]`, err.message);
  res.status(500).json({
    errorCode: 'INTERNAL_SERVER_ERROR',
    message: 'เกิดข้อผิดพลาดภายในระบบ กรุณาลองใหม่อีกครั้ง',
    correlationId: req.correlationId,
  });
});

export { app };

async function startServer() {
  let db: PostgresPersistence | null = null;
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    db = new PostgresPersistence(databaseUrl);
    await db.init();
    const stateOutcome = await store.initPersistence(db);
    sessionManager.attachPersistence(db);
    await sessionManager.hydrateFromDb();
    console.log(`PostgreSQL persistence ready (${stateOutcome})`);
  }

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  // Background persistent timeout scanner (every 30s)
  const timeoutScanner = setInterval(() => {
    scanExpiredResponseTimeouts().catch(() => undefined);
  }, 30_000);

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`IT Repair Dispatch server listening on http://localhost:${PORT}`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    clearInterval(timeoutScanner);
    server.close(async () => {
      if (db) {
        await db.close().catch(() => undefined);
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

const isEntryPoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntryPoint) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
