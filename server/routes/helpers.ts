import type { NextFunction, Request, Response } from 'express';
import { maskEmail, maskPhone, resolveAreaName } from '../../src/shared/srs.ts';
import type { RepairJobRecord, UserRole } from '../../src/shared/srs.ts';
import { store } from '../store.ts';

export function createRateLimiter(maxRequests: number, windowMs: number) {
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

export const authRateLimiter = createRateLimiter(20, 60_000);
export const trackingRateLimiter = createRateLimiter(60, 60_000);

export function csvCell(v: unknown): string {
  const s = String(v ?? '').replace(/\r?\n/g, ' ');
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function formatJobSummary(job: RepairJobRecord, role: UserRole) {
  const customer = store.customers.find((c) => c.customer_id === job.customer_id);
  const equipment = store.equipmentTypes.find((e) => e.equipment_type_id === job.equipment_type_id);
  const symptom = store.symptoms.find((s) => s.symptom_code === job.symptom_code);
  const assignments = store.assignments.filter((a) => a.job_id === job.job_id);
  const activeAsn = job.active_assignment_id
    ? assignments.find((a) => a.assignment_id === job.active_assignment_id) ?? null
    : null;
  const center = activeAsn ? store.centers.find((c) => c.center_id === activeAsn.center_id) : null;
  const tech = activeAsn ? store.technicians.find((t) => t.technician_id === activeAsn.technician_id) : null;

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
