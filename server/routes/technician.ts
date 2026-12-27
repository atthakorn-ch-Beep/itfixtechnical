import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { maskPhone, resolveAreaName } from '../../src/shared/srs.ts';
import { requireAuth, requireRoles } from '../auth.ts';
import { store } from '../store.ts';
import { ALLOWED_STATUS_TRANSITIONS, declineAndAutoRetry, recheckNoMatchJobs } from '../worker.ts';
import { formatJobSummary } from './helpers.ts';

const router = Router();
export { router as technicianRouter };

router.get(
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

router.post(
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

router.post(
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

router.patch(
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
router.get(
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

router.patch(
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
