import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { resolveAreaName, TimeSlotCode } from '../../src/shared/srs.ts';
import type { JobStatus } from '../../src/shared/srs.ts';
import { requireAuth, requireRoles } from '../auth.ts';
import { classifyJob, evaluateMatching } from '../matching.ts';
import { store } from '../store.ts';
import { recheckNoMatchJobs } from '../worker.ts';
import { csvCell, formatJobSummary } from './helpers.ts';

const router = Router();
export { router as adminRouter };

router.get('/api/v1/admin/dashboard', requireAuth, requireRoles('ADMIN'), (_req: Request, res: Response) => {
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

router.get('/api/v1/admin/master', requireAuth, requireRoles('ADMIN'), (_req: Request, res: Response) => {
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

router.post('/api/v1/admin/centers', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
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

router.patch('/api/v1/admin/centers/:centerId', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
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

router.post('/api/v1/admin/technicians', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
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

router.patch('/api/v1/admin/technicians/:techId', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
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

router.post('/api/v1/admin/service-areas', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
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

router.patch('/api/v1/admin/service-areas/:areaId', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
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

router.patch('/api/v1/admin/matching-rules', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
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

router.post('/api/v1/admin/matching/simulate', requireAuth, requireRoles('ADMIN'), (req: Request, res: Response) => {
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
router.post('/api/v1/admin/exceptions/recheck', requireAuth, requireRoles('ADMIN'), async (req: Request, res: Response) => {
  const out = await recheckNoMatchJobs('MANUAL_TRIGGER_RECHECK', 'ADMIN', req.authSession!.user_id, req.correlationId);
  res.json(out);
});

router.get('/api/v1/admin/logs', requireAuth, requireRoles('ADMIN'), (req: Request, res: Response) => {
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
router.get('/api/v1/admin/export', requireAuth, requireRoles('ADMIN'), (req: Request, res: Response) => {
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
