import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyJob, evaluateMatching } from './matching.ts';
import type { MatchingDataset } from './matching.ts';
import type {
  EquipmentTypeRecord,
  MatchingRuleConfig,
  ServiceAreaRecord,
  ServiceCenterRecord,
  SkillCatalogRecord,
  SymptomCatalogRecord,
  TechnicianRecord,
  TechnicianScheduleRecord,
  TechnicianSkillRecord,
} from '../src/shared/srs.ts';

const WORK_DATE = '2026-12-28';

function createBaseDataset(): MatchingDataset {
  const equipmentTypes: EquipmentTypeRecord[] = [
    {
      equipment_type_id: 'EQ-001',
      equipment_type_name: 'Laptop',
      service_type_code: 'COMPUTE_MOBILE',
      default_skill_codes: ['SK-LAPTOP-HW'],
      active: true,
      description: 'Notebook & Laptop',
    },
    {
      equipment_type_id: 'EQ-INACTIVE',
      equipment_type_name: 'Legacy Fax',
      service_type_code: 'LEGACY',
      default_skill_codes: ['SK-LEGACY'],
      active: false,
      description: 'Deprecated',
    },
  ];

  const symptoms: SymptomCatalogRecord[] = [
    {
      symptom_code: 'SYM-NO-POWER',
      equipment_type_id: 'EQ-001',
      symptom_label: 'เปิดไม่ติด',
      required_skill_codes: ['SK-LAPTOP-HW'],
      ambiguous: false,
      active: true,
    },
    {
      symptom_code: 'SYM-DEFAULT-SKILL',
      equipment_type_id: 'EQ-001',
      symptom_label: 'อาการทั่วไป',
      required_skill_codes: [],
      ambiguous: false,
      active: true,
    },
    {
      symptom_code: 'SYM-AMBIGUOUS',
      equipment_type_id: 'EQ-001',
      symptom_label: 'อื่นๆ (โปรดระบุ)',
      required_skill_codes: ['SK-LAPTOP-HW'],
      ambiguous: true,
      clarification_prompt: 'กรุณาระบุรายละเอียดอย่างน้อย 15 ตัวอักษร',
      active: true,
    },
  ];

  const skills: SkillCatalogRecord[] = [
    {
      skill_code: 'SK-LAPTOP-HW',
      skill_name: 'Laptop Hardware',
      equipment_type_id: 'EQ-001',
      minimum_skill_level: 2,
      active: true,
    },
    {
      skill_code: 'SK-NETWORK',
      skill_name: 'Enterprise Network',
      equipment_type_id: 'EQ-001',
      minimum_skill_level: 3,
      active: true,
    },
  ];

  const centers: ServiceCenterRecord[] = [
    {
      center_id: 'CTR-001',
      center_name: 'ศูนย์บริการหลัก',
      province_code: 'BKK',
      district_code: 'BKK-01',
      address: 'Bangkok',
      contact_phone: '02-000-0001',
      supported_equipment_types: ['EQ-001'],
      status: 'ACTIVE',
      created_at: '2026-01-01T00:00:00.000Z',
    },
  ];

  const serviceAreas: ServiceAreaRecord[] = [
    {
      service_area_id: 'SA-001',
      center_id: 'CTR-001',
      province_code: 'BKK',
      district_code: 'BKK-01',
      subdistrict_code: 'BKK-01-01',
      area_priority: 1,
      active: true,
    },
  ];

  const technicians: TechnicianRecord[] = [
    {
      technician_id: 'TEC-001',
      center_id: 'CTR-001',
      technician_name: 'ช่างสมชาย',
      phone: '081-000-0001',
      status: 'ACTIVE',
      max_active_jobs: 4,
      service_quality_score: 90,
      quality_sample_count: 10,
    },
  ];

  const technicianSkills: TechnicianSkillRecord[] = [
    {
      technician_skill_id: 'TSK-001',
      technician_id: 'TEC-001',
      skill_code: 'SK-LAPTOP-HW',
      skill_level: 4,
      certified: true,
      active: true,
    },
  ];

  const schedules: TechnicianScheduleRecord[] = [
    {
      schedule_id: 'SCH-001',
      technician_id: 'TEC-001',
      work_date: WORK_DATE,
      slot_code: 'SLOT-AM',
      slot_start: '09:00',
      slot_end: '12:00',
      capacity: 2,
      booked_count: 0,
      availability_status: 'AVAILABLE',
      updated_at: '2026-01-01T00:00:00.000Z',
    },
  ];

  const rules: MatchingRuleConfig = {
    rule_version: '1.0.0',
    weights: {
      skill_fit: 35,
      area_fit: 25,
      schedule_fit: 20,
      workload_balance: 10,
      service_performance: 10,
    },
    min_match_score: 60,
    neutral_quality_score: 75,
    min_quality_samples: 5,
    response_timeout_minutes: 15,
    max_candidate_attempts: 3,
    max_technical_retries: 2,
    no_match_recheck_minutes: 30,
    effective_from: '2026-01-01T00:00:00.000Z',
    updated_by: 'TEST',
    change_note: 'Unit test rules',
  };

  return {
    equipmentTypes,
    symptoms,
    skills,
    centers,
    serviceAreas,
    technicians,
    technicianSkills,
    schedules,
    activeJobsByTech: {},
    rules,
  };
}

function createBaseJob() {
  return {
    equipment_type_id: 'EQ-001',
    required_skill_codes: ['SK-LAPTOP-HW'],
    province_code: 'BKK',
    district_code: 'BKK-01',
    subdistrict_code: 'BKK-01-01',
    preferred_date: WORK_DATE,
    preferred_time_slot: 'SLOT-AM' as const,
    alternate_time_slots: ['SLOT-PM' as const],
    job_status: 'VALIDATED' as const,
  };
}

describe('classifyJob', () => {
  it('returns required_skill_codes for valid equipment and symptom', () => {
    const ds = createBaseDataset();
    const res = classifyJob('EQ-001', 'SYM-NO-POWER', 'เปิดไม่ติดเลย', ds.equipmentTypes, ds.symptoms);
    assert.equal(res.ok, true);
    assert.deepEqual(res.requiredSkillCodes, ['SK-LAPTOP-HW']);
  });

  it('falls back to equipment default_skill_codes when symptom has empty required_skill_codes', () => {
    const ds = createBaseDataset();
    const res = classifyJob('EQ-001', 'SYM-DEFAULT-SKILL', 'รายละเอียดครบถ้วน', ds.equipmentTypes, ds.symptoms);
    assert.equal(res.ok, true);
    assert.deepEqual(res.requiredSkillCodes, ['SK-LAPTOP-HW']);
  });

  it('rejects inactive or unknown equipment with EQUIPMENT_UNSUPPORTED', () => {
    const ds = createBaseDataset();
    const res = classifyJob('EQ-INACTIVE', 'SYM-NO-POWER', 'detail', ds.equipmentTypes, ds.symptoms);
    assert.equal(res.ok, false);
    assert.equal(res.reasonCode, 'EQUIPMENT_UNSUPPORTED');
  });

  it('rejects ambiguous symptom with short detail (< 15 chars) and accepts >= 15 chars', () => {
    const ds = createBaseDataset();
    const shortRes = classifyJob('EQ-001', 'SYM-AMBIGUOUS', 'สั้นไป', ds.equipmentTypes, ds.symptoms);
    assert.equal(shortRes.ok, false);
    assert.equal(shortRes.reasonCode, 'SYMPTOM_AMBIGUOUS');

    const longRes = classifyJob(
      'EQ-001',
      'SYM-AMBIGUOUS',
      'เครื่องมีเสียงดังและดับเองหลังเปิด 5 นาที',
      ds.equipmentTypes,
      ds.symptoms,
    );
    assert.equal(longRes.ok, true);
    assert.deepEqual(longRes.requiredSkillCodes, ['SK-LAPTOP-HW']);
  });
});

describe('evaluateMatching - Hard Constraints', () => {
  it('matches an eligible technician with full subdistrict & preferred slot', () => {
    const ds = createBaseDataset();
    const result = evaluateMatching(createBaseJob(), ds);

    assert.equal(result.outcome_status, 'MATCHED');
    assert.ok(result.selected);
    assert.equal(result.selected.technician_id, 'TEC-001');
    assert.equal(result.selected.area_specificity, 'SUBDISTRICT');
    assert.equal(result.selected.matched_slot_code, 'SLOT-AM');
    assert.equal(result.selected.matched_slot_is_preferred, true);
    assert.ok(result.selected.total_score >= 90);
  });

  it('rejects with HC-01 when service center is inactive', () => {
    const ds = createBaseDataset();
    ds.centers[0].status = 'SUSPENDED';
    const result = evaluateMatching(createBaseJob(), ds);

    assert.equal(result.outcome_status, 'NO_MATCH_AVAILABLE');
    assert.equal(result.selected, null);
    assert.ok(result.rejected_candidates[0].failed_constraints.some((f) => f.code === 'HC-01'));
  });

  it('rejects with HC-02 when center does not support equipment type', () => {
    const ds = createBaseDataset();
    ds.centers[0].supported_equipment_types = ['EQ-OTHER'];
    const result = evaluateMatching(createBaseJob(), ds);

    assert.equal(result.outcome_status, 'NO_MATCH_AVAILABLE');
    assert.ok(result.rejected_candidates[0].failed_constraints.some((f) => f.code === 'HC-02'));
  });

  it('rejects with HC-03 when customer location is outside service area', () => {
    const ds = createBaseDataset();
    const job = createBaseJob();
    job.province_code = 'CNX';
    job.district_code = 'CNX-01';
    const result = evaluateMatching(job, ds);

    assert.equal(result.outcome_status, 'NO_MATCH_AVAILABLE');
    assert.ok(result.rejected_candidates[0].failed_constraints.some((f) => f.code === 'HC-03'));
  });

  it('rejects with HC-04 when technician is inactive', () => {
    const ds = createBaseDataset();
    ds.technicians[0].status = 'ON_LEAVE';
    const result = evaluateMatching(createBaseJob(), ds);

    assert.equal(result.outcome_status, 'NO_MATCH_AVAILABLE');
    assert.ok(result.rejected_candidates[0].failed_constraints.some((f) => f.code === 'HC-04'));
  });

  it('rejects with HC-05 when skill level is below minimum, and HC-08 when cert expired', () => {
    const ds = createBaseDataset();
    ds.technicianSkills[0].skill_level = 1; // min is 2
    const lowSkillResult = evaluateMatching(createBaseJob(), ds);
    assert.ok(lowSkillResult.rejected_candidates[0].failed_constraints.some((f) => f.code === 'HC-05'));

    ds.technicianSkills[0].skill_level = 4;
    ds.technicianSkills[0].valid_until = '2020-01-01';
    const expiredResult = evaluateMatching(createBaseJob(), ds);
    assert.ok(expiredResult.rejected_candidates[0].failed_constraints.some((f) => f.code === 'HC-08'));
  });

  it('returns WAITING_FOR_AVAILABILITY when all non-schedule constraints pass but no slot is free', () => {
    const ds = createBaseDataset();
    ds.schedules[0].booked_count = ds.schedules[0].capacity;
    ds.schedules[0].availability_status = 'FULL';

    const result = evaluateMatching(createBaseJob(), ds);
    assert.equal(result.outcome_status, 'WAITING_FOR_AVAILABILITY');
    assert.deepEqual(result.summary_reason_codes, ['NO_AVAILABLE_SLOT']);
  });

  it('rejects with HC-07 when technician active jobs reach max_active_jobs', () => {
    const ds = createBaseDataset();
    ds.activeJobsByTech['TEC-001'] = 4;
    const result = evaluateMatching(createBaseJob(), ds);

    assert.equal(result.outcome_status, 'NO_MATCH_AVAILABLE');
    assert.ok(result.rejected_candidates[0].failed_constraints.some((f) => f.code === 'HC-07'));
  });

  it('excludes previously declined technicians via HC-08', () => {
    const ds = createBaseDataset();
    const result = evaluateMatching(createBaseJob(), ds, new Set(['TEC-001']));

    assert.equal(result.outcome_status, 'NO_MATCH_AVAILABLE');
    assert.ok(result.rejected_candidates[0].failed_constraints.some((f) => f.reason_code === 'PREVIOUSLY_DECLINED'));
  });
});

describe('evaluateMatching - Scoring & Tie-breakers', () => {
  it('uses neutral_quality_score when quality_sample_count < min_quality_samples', () => {
    const ds = createBaseDataset();
    ds.technicians[0].quality_sample_count = 2; // < 5
    ds.technicians[0].service_quality_score = 100;

    const result = evaluateMatching(createBaseJob(), ds);
    assert.equal(result.selected?.service_performance_score, 75);
    assert.ok(result.selected?.reason_codes.includes('QUALITY_SCORE_NEUTRAL'));
  });

  it('places candidates below min_match_score into below_min_score', () => {
    const ds = createBaseDataset();
    ds.rules.min_match_score = 99.5;
    const result = evaluateMatching(createBaseJob(), ds);

    assert.equal(result.outcome_status, 'NO_MATCH_AVAILABLE');
    assert.equal(result.selected, null);
    assert.equal(result.below_min_score.length, 1);
    assert.deepEqual(result.summary_reason_codes, ['BELOW_MIN_SCORE']);
  });

  it('breaks ties by workload_ratio ASC when total_score is equal', () => {
    const ds = createBaseDataset();
    ds.rules.weights.workload_balance = 0;
    ds.technicians.push({
      ...ds.technicians[0],
      technician_id: 'TEC-002',
      technician_name: 'ช่างสมหญิง',
    });
    ds.technicianSkills.push({
      ...ds.technicianSkills[0],
      technician_skill_id: 'TSK-002',
      technician_id: 'TEC-002',
    });
    ds.schedules.push({
      ...ds.schedules[0],
      schedule_id: 'SCH-002',
      technician_id: 'TEC-002',
    });
    ds.activeJobsByTech = { 'TEC-001': 2, 'TEC-002': 0 };

    const result = evaluateMatching(createBaseJob(), ds);
    assert.equal(result.outcome_status, 'MATCHED');
    assert.equal(result.ranked_eligible.length, 2);
    assert.equal(result.selected?.technician_id, 'TEC-002');
  });
});
