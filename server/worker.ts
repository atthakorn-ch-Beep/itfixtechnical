/**
 * Serialized Assignment Worker (SRS-ITR-001 Section 5, 7.6, 7.7).
 * Guarantees no duplicate active assignments, atomic capacity re-check before booking,
 * slot release on decline/cancel/timeout, and automatic retry without human-in-the-loop.
 */

import type {
  JobAssignmentRecord,
  JobStatus,
  MatchEvaluationResult,
  RepairJobRecord,
  TimeSlotCode,
  UserRole,
} from '../src/shared/srs.ts';
import { evaluateMatching } from './matching.ts';
import { store } from './store.ts';

export const ALLOWED_STATUS_TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  NEW: ['NEED_CUSTOMER_INFO', 'VALIDATED', 'CANCELLED'],
  NEED_CUSTOMER_INFO: ['VALIDATED', 'CANCELLED'],
  VALIDATED: ['MATCHING', 'CANCELLED'],
  MATCHING: ['MATCHED', 'WAITING_FOR_AVAILABILITY', 'NO_MATCH_AVAILABLE', 'SYSTEM_ERROR'],
  MATCHED: ['ASSIGNED', 'AUTO_RETRY', 'NO_MATCH_AVAILABLE'],
  ASSIGNED: ['ACCEPTED', 'REJECTED_BY_TECH', 'AUTO_RETRY', 'CANCELLED'],
  ACCEPTED: ['IN_PROGRESS', 'CANCELLED'],
  REJECTED_BY_TECH: ['AUTO_RETRY', 'NO_MATCH_AVAILABLE', 'WAITING_FOR_AVAILABILITY'],
  WAITING_FOR_AVAILABILITY: ['MATCHING', 'CANCELLED', 'NEED_CUSTOMER_INFO'],
  NO_MATCH_AVAILABLE: ['MATCHING', 'CANCELLED'],
  AUTO_RETRY: ['MATCHING', 'NO_MATCH_AVAILABLE', 'WAITING_FOR_AVAILABILITY', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
  SYSTEM_ERROR: ['AUTO_RETRY', 'MATCHING', 'CANCELLED'],
};

function releaseBookedSlot(techId: string, workDate: string, slotCode: TimeSlotCode): void {
  const slot = store.schedules.find(
    (sc) => sc.technician_id === techId && sc.work_date === workDate && sc.slot_code === slotCode,
  );
  if (!slot) return;
  slot.booked_count = Math.max(0, slot.booked_count - 1);
  if (slot.availability_status === 'FULL' && slot.booked_count < slot.capacity) {
    slot.availability_status = 'AVAILABLE';
  }
  slot.updated_at = new Date().toISOString();
}

function bookSlot(techId: string, workDate: string, slotCode: TimeSlotCode): boolean {
  const slot = store.schedules.find(
    (sc) => sc.technician_id === techId && sc.work_date === workDate && sc.slot_code === slotCode,
  );
  if (!slot || slot.availability_status !== 'AVAILABLE' || slot.booked_count >= slot.capacity) {
    return false;
  }
  slot.booked_count += 1;
  if (slot.booked_count >= slot.capacity) {
    slot.availability_status = 'FULL';
  }
  slot.updated_at = new Date().toISOString();
  return true;
}

export function getPreviouslyDeclinedTechIds(jobId: string): Set<string> {
  const set = new Set<string>();
  for (const asn of store.assignments) {
    if (asn.job_id === jobId && (asn.assignment_status === 'DECLINED' || asn.assignment_status === 'RELEASED')) {
      set.add(asn.technician_id);
    }
  }
  return set;
}

export interface DispatchOutcome {
  job: RepairJobRecord;
  assignment: JobAssignmentRecord | null;
  evaluation: MatchEvaluationResult;
}

export async function runAutoMatchAndAssign(
  jobId: string,
  opts: {
    actorType?: UserRole;
    actorId?: string;
    correlationId?: string;
    retryCount?: number;
  } = {},
): Promise<DispatchOutcome> {
  return store.runSerialized(() => {
    const job = store.jobs.find((j) => j.job_id === jobId);
    if (!job) throw new Error('JOB_NOT_FOUND');

    const rules = store.getActiveRules();
    const retryCount = opts.retryCount ?? 0;

    // Guard against duplicate active assignment (FR-018)
    if (job.active_assignment_id) {
      const existing = store.assignments.find(
        (a) =>
          a.assignment_id === job.active_assignment_id &&
          (a.assignment_status === 'ASSIGNED' || a.assignment_status === 'ACCEPTED'),
      );
      if (existing) {
        const evalResult = evaluateMatching(job, store.buildMatchingDataset());
        return { job, assignment: existing, evaluation: evalResult };
      }
    }

    const excluded = getPreviouslyDeclinedTechIds(job.job_id);
    if (retryCount >= rules.max_candidate_attempts) {
      job.job_status = 'NO_MATCH_AVAILABLE';
      job.reason_codes = ['MAX_RETRY_REACHED'];
      job.matched_rule_version = rules.rule_version;
      job.updated_at = new Date().toISOString();
      store.addLog({
        event_type: 'MATCH_NO_RESULT',
        entity_type: 'Repair_Job',
        entity_id: job.job_id,
        actor_type: opts.actorType ?? 'SYSTEM',
        actor_id: opts.actorId ?? 'MATCHING_WORKER',
        result: 'FAILED',
        reason_code: 'MAX_RETRY_REACHED',
        correlation_id: opts.correlationId,
        detail: { retry_count: retryCount, rule_version: rules.rule_version },
      });
      return {
        job,
        assignment: null,
        evaluation: {
          rule_version: rules.rule_version,
          min_match_score: rules.min_match_score,
          selected: null,
          ranked_eligible: [],
          below_min_score: [],
          rejected_candidates: [],
          outcome_status: 'NO_MATCH_AVAILABLE',
          summary_reason_codes: ['MAX_RETRY_REACHED'],
          processing_ms: 1,
        },
      };
    }

    job.job_status = 'MATCHING';
    job.updated_at = new Date().toISOString();

    const dataset = store.buildMatchingDataset();
    const evalResult = evaluateMatching(job, dataset, excluded);

    store.addLog({
      event_type: 'MATCH_COMPLETED',
      entity_type: 'Repair_Job',
      entity_id: job.job_id,
      actor_type: opts.actorType ?? 'SYSTEM',
      actor_id: opts.actorId ?? 'MATCHING_WORKER',
      result: evalResult.selected ? 'SUCCESS' : 'FAILED',
      reason_code: evalResult.summary_reason_codes[0],
      correlation_id: opts.correlationId,
      detail: {
        rule_version: evalResult.rule_version,
        eligible_count: evalResult.ranked_eligible.length,
        rejected_count: evalResult.rejected_candidates.length,
        processing_ms: evalResult.processing_ms,
      },
    });

    if (!evalResult.selected || !evalResult.selected.matched_slot_code) {
      job.job_status =
        evalResult.outcome_status === 'WAITING_FOR_AVAILABILITY'
          ? 'WAITING_FOR_AVAILABILITY'
          : 'NO_MATCH_AVAILABLE';
      job.reason_codes = evalResult.summary_reason_codes;
      job.matched_rule_version = evalResult.rule_version;
      job.active_assignment_id = undefined;
      job.updated_at = new Date().toISOString();

      store.addLog({
        event_type: 'MATCH_NO_RESULT',
        entity_type: 'Repair_Job',
        entity_id: job.job_id,
        actor_type: 'SYSTEM',
        actor_id: 'MATCHING_WORKER',
        result: 'FAILED',
        reason_code: evalResult.summary_reason_codes[0],
        correlation_id: opts.correlationId,
        detail: {
          outcome: job.job_status,
          reason_codes: evalResult.summary_reason_codes,
          rule_version: evalResult.rule_version,
        },
      });
      store.addNotification({
        job_id: job.job_id,
        recipient_type: 'CUSTOMER',
        recipient_id: job.customer_id,
        channel: 'IN_APP',
        template_code: job.job_status === 'WAITING_FOR_AVAILABILITY' ? 'WAIT_SLOT_NOTICE' : 'NO_MATCH_NOTICE',
        summary:
          job.job_status === 'WAITING_FOR_AVAILABILITY'
            ? `งาน ${job.job_id} ยังไม่มีช่วงเวลาว่างตรงตามนัดหมาย กรุณาเลือกวัน/ช่วงเวลาทางเลือกเพิ่มเติม`
            : `งาน ${job.job_id} ยังไม่พบผู้ให้บริการที่ผ่านเงื่อนไข ระบบจะตรวจสอบซ้ำอัตโนมัติเมื่อข้อมูลศูนย์/ตารางเวลาอัปเดต`,
      });
      return { job, assignment: null, evaluation: evalResult };
    }

    // Atomic re-check & book slot (FR-019)
    const chosen = evalResult.selected;
    const slotCode = chosen.matched_slot_code!;
    const booked = bookSlot(chosen.technician_id, job.preferred_date, slotCode);
    if (!booked) {
      job.job_status = 'WAITING_FOR_AVAILABILITY';
      job.reason_codes = ['NO_AVAILABLE_SLOT'];
      job.updated_at = new Date().toISOString();
      return { job, assignment: null, evaluation: evalResult };
    }

    const now = new Date();
    const due = new Date(now.getTime() + rules.response_timeout_minutes * 60 * 1000);
    const assignment: JobAssignmentRecord = {
      assignment_id: store.nextId('ASN'),
      job_id: job.job_id,
      center_id: chosen.center_id,
      technician_id: chosen.technician_id,
      match_score: chosen.total_score,
      skill_score: chosen.skill_score,
      area_score: chosen.area_score,
      schedule_score: chosen.schedule_score,
      workload_score: chosen.workload_score,
      service_performance_score: chosen.service_performance_score,
      area_specificity: chosen.area_specificity ?? 'PROVINCE',
      booked_slot_code: slotCode,
      booked_date: job.preferred_date,
      reason_codes: chosen.reason_codes,
      rule_version: evalResult.rule_version,
      assignment_status: 'ASSIGNED',
      idempotency_key: `asn-${job.job_id}-r${retryCount}`,
      assigned_at: now.toISOString(),
      response_due_at: due.toISOString(),
      retry_count: retryCount,
    };

    store.assignments.unshift(assignment);
    job.job_status = 'ASSIGNED';
    job.active_assignment_id = assignment.assignment_id;
    job.reason_codes = chosen.reason_codes;
    job.matched_rule_version = evalResult.rule_version;
    job.updated_at = now.toISOString();

    store.addLog({
      event_type: 'JOB_ASSIGNED',
      entity_type: 'Job_Assignment',
      entity_id: assignment.assignment_id,
      actor_type: 'SYSTEM',
      actor_id: 'ASSIGNMENT_WORKER',
      result: 'SUCCESS',
      reason_code: chosen.reason_codes[0],
      correlation_id: opts.correlationId,
      detail: {
        job_id: job.job_id,
        center_id: chosen.center_id,
        technician_id: chosen.technician_id,
        match_score: chosen.total_score,
        rule_version: evalResult.rule_version,
        retry_count: retryCount,
      },
    });
    store.addNotification({
      job_id: job.job_id,
      recipient_type: 'TECHNICIAN',
      recipient_id: chosen.technician_id,
      channel: 'IN_APP',
      template_code: 'JOB_ASSIGNED_ALERT',
      summary: `มอบหมายงาน ${job.job_id} (คะแนน ${chosen.total_score}) กรุณาตอบรับภายใน ${rules.response_timeout_minutes} นาที`,
    });
    store.addNotification({
      job_id: job.job_id,
      recipient_type: 'CUSTOMER',
      recipient_id: job.customer_id,
      channel: 'IN_APP',
      template_code: 'TECH_ASSIGNED_NOTICE',
      summary: `ระบบจับคู่ช่าง ${chosen.technician_name} (${chosen.center_name}) ให้กับงาน ${job.job_id} เรียบร้อยแล้ว`,
    });

    return { job, assignment, evaluation: evalResult };
  });
}

export async function declineAndAutoRetry(
  assignmentId: string,
  reasonCode: string,
  note: string | undefined,
  actorType: UserRole,
  actorId: string,
  correlationId?: string,
): Promise<DispatchOutcome> {
  const result = await store.runSerialized(() => {
    const asn = store.assignments.find((a) => a.assignment_id === assignmentId);
    if (!asn) throw new Error('ASSIGNMENT_NOT_FOUND');
    if (asn.assignment_status !== 'ASSIGNED') {
      throw new Error('INVALID_ASSIGNMENT_STATE');
    }
    const job = store.jobs.find((j) => j.job_id === asn.job_id);
    if (!job) throw new Error('JOB_NOT_FOUND');

    asn.assignment_status = 'DECLINED';
    asn.decline_reason_code = reasonCode;
    asn.decline_note = note;
    releaseBookedSlot(asn.technician_id, asn.booked_date, asn.booked_slot_code);

    job.active_assignment_id = undefined;
    job.job_status = 'AUTO_RETRY';
    job.updated_at = new Date().toISOString();

    store.addLog({
      event_type: 'TECHNICIAN_DECLINED',
      entity_type: 'Job_Assignment',
      entity_id: asn.assignment_id,
      actor_type: actorType,
      actor_id: actorId,
      result: 'RETRIED',
      reason_code: reasonCode,
      correlation_id: correlationId,
      detail: { job_id: job.job_id, technician_id: asn.technician_id, retry_next: asn.retry_count + 1 },
    });

    return { jobId: job.job_id, nextRetry: asn.retry_count + 1 };
  });

  // Immediately run automated re-assignment for next ranked candidate (FR-020)
  return runAutoMatchAndAssign(result.jobId, {
    actorType: 'SYSTEM',
    actorId: 'AUTO_RETRY_WORKER',
    correlationId,
    retryCount: result.nextRetry,
  });
}

export async function recheckNoMatchJobs(
  triggerReason: string,
  actorType: UserRole,
  actorId: string,
  correlationId?: string,
): Promise<{ checked: number; matched: number; jobIds: string[] }> {
  const candidates = store.jobs
    .filter((j) => j.job_status === 'NO_MATCH_AVAILABLE' || j.job_status === 'WAITING_FOR_AVAILABILITY' || j.job_status === 'AUTO_RETRY')
    .map((j) => j.job_id);

  let matched = 0;
  for (const jobId of candidates) {
    const out = await runAutoMatchAndAssign(jobId, {
      actorType,
      actorId,
      correlationId,
      retryCount: 0,
    });
    if (out.assignment) matched += 1;
  }

  if (candidates.length > 0) {
    store.addLog({
      event_type: 'EXCEPTION_RECHECK',
      entity_type: 'System',
      entity_id: triggerReason,
      actor_type: actorType,
      actor_id: actorId,
      result: 'SUCCESS',
      correlation_id: correlationId,
      detail: { checked: candidates.length, newly_matched: matched },
    });
  }
  return { checked: candidates.length, matched, jobIds: candidates };
}

let timeoutScanInFlight = false;

export async function scanExpiredResponseTimeouts(): Promise<number> {
  if (timeoutScanInFlight) return 0;
  timeoutScanInFlight = true;
  try {
    const nowMs = Date.now();
    const expired = store.assignments.filter(
      (a) =>
        a.assignment_status === 'ASSIGNED' &&
        a.response_due_at &&
        new Date(a.response_due_at).getTime() < nowMs,
    );
    for (const asn of expired) {
      try {
        await declineAndAutoRetry(
          asn.assignment_id,
          'TIMEOUT_NO_RESPONSE',
          'หมดเวลาตอบรับงานอัตโนมัติ (SLA Timeout)',
          'SYSTEM',
          'TIMEOUT_SCANNER',
        );
      } catch {
        // ignore if already transitioned concurrently
      }
    }
    return expired.length;
  } finally {
    timeoutScanInFlight = false;
  }
}

export async function cancelJobAndReleaseSlot(
  jobId: string,
  actorType: UserRole,
  actorId: string,
  correlationId?: string,
): Promise<RepairJobRecord> {
  return store.runSerialized(() => {
    const job = store.jobs.find((j) => j.job_id === jobId);
    if (!job) throw new Error('JOB_NOT_FOUND');
    if (job.job_status === 'COMPLETED' || job.job_status === 'CANCELLED') {
      throw new Error('INVALID_JOB_STATE');
    }
    if (job.active_assignment_id) {
      const asn = store.assignments.find((a) => a.assignment_id === job.active_assignment_id);
      if (asn && (asn.assignment_status === 'ASSIGNED' || asn.assignment_status === 'ACCEPTED')) {
        asn.assignment_status = 'RELEASED';
        releaseBookedSlot(asn.technician_id, asn.booked_date, asn.booked_slot_code);
      }
      job.active_assignment_id = undefined;
    }
    const prev = job.job_status;
    job.job_status = 'CANCELLED';
    job.updated_at = new Date().toISOString();
    store.addLog({
      event_type: 'JOB_STATUS_CHANGED',
      entity_type: 'Repair_Job',
      entity_id: job.job_id,
      actor_type: actorType,
      actor_id: actorId,
      result: 'SUCCESS',
      correlation_id: correlationId,
      detail: { from: prev, to: 'CANCELLED' },
    });
    return job;
  });
}
