import crypto from 'node:crypto';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { maskEmail, maskPhone, resolveAreaName, TimeSlotCode, Urgency } from '../../src/shared/srs.ts';
import type { RepairJobRecord } from '../../src/shared/srs.ts';
import { attachOptionalAuth, requireAuth } from '../auth.ts';
import { classifyJob } from '../matching.ts';
import { store } from '../store.ts';
import { cancelJobAndReleaseSlot, runAutoMatchAndAssign } from '../worker.ts';
import { formatJobSummary, trackingRateLimiter } from './helpers.ts';

const router = Router();
export { router as jobsRouter };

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

router.post('/api/v1/jobs', attachOptionalAuth, async (req: Request, res: Response) => {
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
router.get('/api/v1/jobs/:jobId/tracking', trackingRateLimiter, (req: Request, res: Response) => {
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

router.patch('/api/v1/jobs/:jobId', attachOptionalAuth, async (req: Request, res: Response) => {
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

router.post('/api/v1/jobs/:jobId/cancel', requireAuth, async (req: Request, res: Response) => {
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
router.get('/api/v1/jobs', requireAuth, (req: Request, res: Response) => {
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

router.get('/api/v1/jobs/:jobId', requireAuth, (req: Request, res: Response) => {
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
