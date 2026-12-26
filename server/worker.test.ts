import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { store } from './store.ts';
import {
  cancelJobAndReleaseSlot,
  declineAndAutoRetry,
  recheckNoMatchJobs,
  runAutoMatchAndAssign,
  scanExpiredResponseTimeouts,
} from './worker.ts';
import type { RepairJobRecord } from '../src/shared/srs.ts';

function createSampleJob(overrides: Partial<RepairJobRecord> = {}): RepairJobRecord {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const workDate = tomorrow.toISOString().slice(0, 10);
  const now = new Date().toISOString();
  const jobId = store.nextId('JOB');
  return {
    job_id: jobId,
    idempotency_key: `idem-${jobId}`,
    customer_id: 'CUS-000001',
    equipment_type_id: 'EQ-001',
    symptom_code: 'BOOT_FAILURE',
    symptom_detail: 'เครื่องเปิดไม่ติด ไฟสถานะไม่ขึ้นเลย',
    required_skill_codes: ['SK-LAPTOP-HW'],
    urgency: 'NORMAL',
    province_code: '10',
    district_code: '1004',
    subdistrict_code: '100402',
    address_detail: '123 ถนนสีลม',
    preferred_date: workDate,
    preferred_time_slot: 'SLOT-AM',
    alternate_time_slots: ['SLOT-PM', 'SLOT-EV'],
    job_status: 'VALIDATED',
    reason_codes: [],
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe('worker - runAutoMatchAndAssign', () => {
  beforeEach(() => {
    store.resetForTest();
  });

  it('assigns an eligible technician, books the schedule slot, and updates job status to ASSIGNED', async () => {
    const job = createSampleJob();
    store.jobs.unshift(job);

    const outcome = await runAutoMatchAndAssign(job.job_id);
    assert.ok(outcome.assignment);
    assert.equal(outcome.job.job_status, 'ASSIGNED');
    assert.equal(outcome.job.active_assignment_id, outcome.assignment.assignment_id);
    assert.equal(outcome.assignment.assignment_status, 'ASSIGNED');

    const slot = store.schedules.find(
      (s) =>
        s.technician_id === outcome.assignment!.technician_id &&
        s.work_date === outcome.assignment!.booked_date &&
        s.slot_code === outcome.assignment!.booked_slot_code,
    );
    assert.ok(slot);
    assert.ok(slot.booked_count >= 1);
  });

  it('guards against duplicate active assignment when job already has an ASSIGNED assignment', async () => {
    const job = createSampleJob();
    store.jobs.unshift(job);

    const first = await runAutoMatchAndAssign(job.job_id);
    const second = await runAutoMatchAndAssign(job.job_id);

    assert.ok(first.assignment);
    assert.equal(second.assignment?.assignment_id, first.assignment.assignment_id);
  });

  it('stops retrying when retryCount reaches max_candidate_attempts', async () => {
    const job = createSampleJob();
    store.jobs.unshift(job);
    const maxAttempts = store.getActiveRules().max_candidate_attempts;

    const outcome = await runAutoMatchAndAssign(job.job_id, { retryCount: maxAttempts });
    assert.equal(outcome.assignment, null);
    assert.equal(outcome.job.job_status, 'NO_MATCH_AVAILABLE');
    assert.deepEqual(outcome.job.reason_codes, ['MAX_RETRY_REACHED']);
  });
});

describe('worker - declineAndAutoRetry', () => {
  beforeEach(() => {
    store.resetForTest();
  });

  it('marks assignment DECLINED, releases the booked slot, and auto-assigns next candidate', async () => {
    const job = createSampleJob();
    store.jobs.unshift(job);

    const first = await runAutoMatchAndAssign(job.job_id);
    assert.ok(first.assignment);
    const firstAsn = first.assignment;
    const firstTechId = firstAsn.technician_id;

    const slotBeforeRelease = store.schedules.find(
      (s) =>
        s.technician_id === firstTechId &&
        s.work_date === firstAsn.booked_date &&
        s.slot_code === firstAsn.booked_slot_code,
    );
    const bookedBefore = slotBeforeRelease?.booked_count ?? 0;

    const retryOutcome = await declineAndAutoRetry(
      firstAsn.assignment_id,
      'TECH_BUSY',
      'ติดงานด่วนหน้างาน',
      'TECHNICIAN',
      firstTechId,
    );

    assert.equal(firstAsn.assignment_status, 'DECLINED');
    assert.equal(firstAsn.decline_reason_code, 'TECH_BUSY');
    assert.equal(slotBeforeRelease?.booked_count, Math.max(0, bookedBefore - 1));

    // Either another technician was assigned, or no more candidates matched
    if (retryOutcome.assignment) {
      assert.notEqual(retryOutcome.assignment.technician_id, firstTechId);
      assert.equal(retryOutcome.assignment.retry_count, 1);
      assert.equal(retryOutcome.job.job_status, 'ASSIGNED');
    } else {
      assert.ok(
        retryOutcome.job.job_status === 'NO_MATCH_AVAILABLE' ||
          retryOutcome.job.job_status === 'WAITING_FOR_AVAILABILITY',
      );
    }
  });
});

describe('worker - cancelJobAndReleaseSlot', () => {
  beforeEach(() => {
    store.resetForTest();
  });

  it('cancels an assigned job, releases its assignment and slot', async () => {
    const job = createSampleJob();
    store.jobs.unshift(job);

    const assigned = await runAutoMatchAndAssign(job.job_id);
    assert.ok(assigned.assignment);
    const asn = assigned.assignment;

    const slot = store.schedules.find(
      (s) =>
        s.technician_id === asn.technician_id &&
        s.work_date === asn.booked_date &&
        s.slot_code === asn.booked_slot_code,
    );
    const bookedBefore = slot?.booked_count ?? 0;

    const cancelled = await cancelJobAndReleaseSlot(job.job_id, 'CUSTOMER', job.customer_id);
    assert.equal(cancelled.job_status, 'CANCELLED');
    assert.equal(cancelled.active_assignment_id, undefined);
    assert.equal(asn.assignment_status, 'RELEASED');
    assert.equal(slot?.booked_count, Math.max(0, bookedBefore - 1));
  });
});

describe('worker - recheckNoMatchJobs & scanExpiredResponseTimeouts', () => {
  beforeEach(() => {
    store.resetForTest();
  });

  it('recheckNoMatchJobs matches a previously unmatched job once eligible', async () => {
    const job = createSampleJob({ job_status: 'NO_MATCH_AVAILABLE' });
    store.jobs.unshift(job);

    const res = await recheckNoMatchJobs('MANUAL_RECHECK', 'ADMIN', 'ADMIN-01');
    assert.ok(res.checked >= 1);
    assert.ok(res.jobIds.includes(job.job_id));
    assert.equal(job.job_status, 'ASSIGNED');
  });

  it('scanExpiredResponseTimeouts auto-declines expired ASSIGNED assignments', async () => {
    const job = createSampleJob();
    store.jobs.unshift(job);

    const assigned = await runAutoMatchAndAssign(job.job_id);
    assert.ok(assigned.assignment);
    const asn = assigned.assignment;
    // Force expiration in the past
    asn.response_due_at = new Date(Date.now() - 60_000).toISOString();

    const expiredCount = await scanExpiredResponseTimeouts();
    assert.ok(expiredCount >= 1);
    assert.equal(asn.assignment_status, 'DECLINED');
    assert.equal(asn.decline_reason_code, 'TIMEOUT_NO_RESPONSE');
  });
});
