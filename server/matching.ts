/**
 * Pure Deterministic Matching Engine (SRS-ITR-001 Section 7).
 * Strictly rule-based: Hard Constraints (HC-01..HC-09) -> Weighted Scoring -> Tie-breakers.
 * No AI decisions, no side effects, 100% unit-testable and traceable.
 */

import type {
  CandidateEvaluation,
  EquipmentTypeRecord,
  MatchEvaluationResult,
  MatchingRuleConfig,
  RepairJobRecord,
  ServiceAreaRecord,
  ServiceCenterRecord,
  SkillCatalogRecord,
  SymptomCatalogRecord,
  TechnicianRecord,
  TechnicianScheduleRecord,
  TechnicianSkillRecord,
  TimeSlotCode,
} from '../src/shared/srs.ts';

export interface MatchingDataset {
  equipmentTypes: EquipmentTypeRecord[];
  symptoms: SymptomCatalogRecord[];
  skills: SkillCatalogRecord[];
  centers: ServiceCenterRecord[];
  serviceAreas: ServiceAreaRecord[];
  technicians: TechnicianRecord[];
  technicianSkills: TechnicianSkillRecord[];
  schedules: TechnicianScheduleRecord[];
  activeJobsByTech: Record<string, number>;
  rules: MatchingRuleConfig;
}

export interface ClassificationOutcome {
  ok: boolean;
  requiredSkillCodes: string[];
  reasonCode?: string;
  clarificationPrompt?: string;
}

export function classifyJob(
  equipmentTypeId: string,
  symptomCode: string,
  symptomDetail: string,
  equipmentTypes: EquipmentTypeRecord[],
  symptoms: SymptomCatalogRecord[],
): ClassificationOutcome {
  const eq = equipmentTypes.find((e) => e.equipment_type_id === equipmentTypeId && e.active);
  if (!eq) {
    return {
      ok: false,
      requiredSkillCodes: [],
      reasonCode: 'EQUIPMENT_UNSUPPORTED',
      clarificationPrompt: 'ไม่พบประเภทอุปกรณ์ที่เลือกในระบบ กรุณาเลือกประเภทอุปกรณ์มาตรฐาน',
    };
  }

  const symptom = symptoms.find(
    (s) => s.symptom_code === symptomCode && s.equipment_type_id === equipmentTypeId && s.active,
  );
  if (!symptom) {
    return {
      ok: false,
      requiredSkillCodes: [],
      reasonCode: 'SYMPTOM_AMBIGUOUS',
      clarificationPrompt: 'กรุณาเลือกอาการเสียมาตรฐานให้ตรงกับประเภทอุปกรณ์',
    };
  }

  if (symptom.ambiguous && symptomDetail.trim().length < 15) {
    return {
      ok: false,
      requiredSkillCodes: [],
      reasonCode: 'SYMPTOM_AMBIGUOUS',
      clarificationPrompt:
        symptom.clarification_prompt ??
        'อาการเสียที่ระบุยังไม่ชัดเจน กรุณาอธิบายลักษณะปัญหา ข้อความผิดพลาด หรือสิ่งที่เกิดก่อนเสียอย่างน้อย 15 ตัวอักษร',
    };
  }

  const required = Array.from(
    new Set(symptom.required_skill_codes.length > 0 ? symptom.required_skill_codes : eq.default_skill_codes),
  );
  return { ok: true, requiredSkillCodes: required };
}

function matchAreaSpecificity(
  activeAreas: ServiceAreaRecord[],
  provinceCode: string,
  districtCode: string,
  subdistrictCode: string | undefined,
): { matched: boolean; specificity: 'SUBDISTRICT' | 'DISTRICT' | 'PROVINCE' | null; priority: number } {
  let bestSpec: 'SUBDISTRICT' | 'DISTRICT' | 'PROVINCE' | null = null;
  let bestRank = 0;
  let bestPriority = 999;

  for (const area of activeAreas) {
    if (area.province_code !== provinceCode) continue;
    let spec: 'SUBDISTRICT' | 'DISTRICT' | 'PROVINCE' | null = null;
    let rank = 0;
    if (area.subdistrict_code && subdistrictCode && area.subdistrict_code === subdistrictCode && area.district_code === districtCode) {
      spec = 'SUBDISTRICT';
      rank = 3;
    } else if (area.district_code && area.district_code === districtCode && !area.subdistrict_code) {
      spec = 'DISTRICT';
      rank = 2;
    } else if (!area.district_code && !area.subdistrict_code) {
      spec = 'PROVINCE';
      rank = 1;
    }
    if (rank > bestRank || (rank === bestRank && rank > 0 && area.area_priority < bestPriority)) {
      bestSpec = spec;
      bestRank = rank;
      bestPriority = area.area_priority;
    }
  }
  return { matched: bestSpec !== null, specificity: bestSpec, priority: bestPriority };
}

const SPEC_RANK: Record<'SUBDISTRICT' | 'DISTRICT' | 'PROVINCE', number> = {
  SUBDISTRICT: 3,
  DISTRICT: 2,
  PROVINCE: 1,
};

function isCertValid(validUntil: string | undefined, today: string): boolean {
  if (!validUntil) return true;
  return validUntil >= today;
}

export function evaluateMatching(
  job: Pick<
    RepairJobRecord,
    | 'equipment_type_id'
    | 'required_skill_codes'
    | 'province_code'
    | 'district_code'
    | 'subdistrict_code'
    | 'preferred_date'
    | 'preferred_time_slot'
    | 'alternate_time_slots'
    | 'job_status'
  >,
  dataset: MatchingDataset,
  excludedTechnicianIds: Set<string> = new Set(),
): MatchEvaluationResult {
  const startedAt = Date.now();
  const { rules } = dataset;
  const today = new Date().toISOString().slice(0, 10);

  const skillMap = new Map(dataset.skills.map((s) => [s.skill_code, s]));
  const centerMap = new Map(dataset.centers.map((c) => [c.center_id, c]));

  // Pre-index areas, active skills, and available schedules for the target date (O(N) instead of O(T * N))
  const areasByCenter = new Map<string, ServiceAreaRecord[]>();
  for (const area of dataset.serviceAreas) {
    if (!area.active) continue;
    const list = areasByCenter.get(area.center_id);
    if (list) list.push(area);
    else areasByCenter.set(area.center_id, [area]);
  }

  const skillsByTech = new Map<string, Map<string, TechnicianSkillRecord>>();
  for (const ts of dataset.technicianSkills) {
    if (!ts.active) continue;
    let map = skillsByTech.get(ts.technician_id);
    if (!map) {
      map = new Map();
      skillsByTech.set(ts.technician_id, map);
    }
    map.set(ts.skill_code, ts);
  }

  const availableSlotByTech = new Map<string, TechnicianScheduleRecord>();
  for (const sc of dataset.schedules) {
    if (sc.work_date === job.preferred_date && sc.availability_status === 'AVAILABLE' && sc.booked_count < sc.capacity) {
      availableSlotByTech.set(`${sc.technician_id}|${sc.slot_code}`, sc);
    }
  }

  const evaluated: CandidateEvaluation[] = [];
  let hadNonSchedulePassWithMissingSlot = false;

  for (const tech of dataset.technicians) {
    const center = centerMap.get(tech.center_id);
    const failed: { code: string; reason_code: string; message: string }[] = [];
    const activeJobs = dataset.activeJobsByTech[tech.technician_id] ?? 0;

    if (!center) {
      failed.push({ code: 'HC-01', reason_code: 'CENTER_INACTIVE', message: 'ไม่พบศูนย์บริการต้นสังกัด' });
    } else {
      // HC-01: Service center active
      if (center.status !== 'ACTIVE') {
        failed.push({ code: 'HC-01', reason_code: 'CENTER_INACTIVE', message: 'ศูนย์บริการปิดใช้งานหรือถูกระงับ' });
      }
      // HC-02: Center supports equipment type
      if (!center.supported_equipment_types.includes(job.equipment_type_id)) {
        failed.push({ code: 'HC-02', reason_code: 'EQUIPMENT_UNSUPPORTED', message: 'ศูนย์บริการไม่รองรับประเภทอุปกรณ์นี้' });
      }
    }

    // HC-03: Customer location within center service area
    const areaCheck = center
      ? matchAreaSpecificity(
          areasByCenter.get(center.center_id) ?? [],
          job.province_code,
          job.district_code,
          job.subdistrict_code,
        )
      : { matched: false, specificity: null, priority: 999 };
    if (!areaCheck.matched) {
      failed.push({ code: 'HC-03', reason_code: 'OUT_OF_AREA', message: 'อยู่นอกพื้นที่ให้บริการของศูนย์' });
    }

    // HC-04: Technician active
    if (tech.status !== 'ACTIVE') {
      failed.push({ code: 'HC-04', reason_code: 'TECH_INACTIVE', message: `สถานะช่างเป็น ${tech.status}` });
    }

    // HC-08: Suspension / expired cert / previously declined
    if (excludedTechnicianIds.has(tech.technician_id)) {
      failed.push({ code: 'HC-08', reason_code: 'PREVIOUSLY_DECLINED', message: 'ช่างปฏิเสธงานนี้ไปแล้วในรอบก่อนหน้า' });
    }

    // HC-05: Required skills all matched & >= minimum level & cert not expired
    const techSkillMap = skillsByTech.get(tech.technician_id);
    let skillMarginSum = 0;
    let certifiedMatches = 0;
    let missingSkillMsg = '';
    for (const reqCode of job.required_skill_codes) {
      const skillMeta = skillMap.get(reqCode);
      const minLevel = skillMeta?.minimum_skill_level ?? 2;
      const owned = techSkillMap?.get(reqCode);
      if (!owned) {
        missingSkillMsg = `ขาดทักษะ ${skillMeta?.skill_name ?? reqCode}`;
        break;
      }
      if (!isCertValid(owned.valid_until, today)) {
        missingSkillMsg = `ใบรับรองทักษะ ${reqCode} หมดอายุแล้ว`;
        failed.push({ code: 'HC-08', reason_code: 'NO_SKILL', message: missingSkillMsg });
        break;
      }
      if (owned.skill_level < minLevel) {
        missingSkillMsg = `ระดับทักษะ ${reqCode} ต่ำกว่าขั้นต่ำ (${owned.skill_level}/${minLevel})`;
        break;
      }
      skillMarginSum += Math.min(2, owned.skill_level - minLevel);
      if (owned.certified) certifiedMatches += 1;
    }
    if (missingSkillMsg && !failed.some((f) => f.code === 'HC-08' && f.message === missingSkillMsg)) {
      failed.push({ code: 'HC-05', reason_code: 'NO_SKILL', message: missingSkillMsg });
    }

    // HC-07: Not over max_active_jobs
    if (activeJobs >= tech.max_active_jobs) {
      failed.push({
        code: 'HC-07',
        reason_code: 'CAPACITY_FULL',
        message: `ภาระงานเต็มความจุ (${activeJobs}/${tech.max_active_jobs})`,
      });
    }

    // HC-09: Validated job & required skills present
    if (job.required_skill_codes.length === 0) {
      failed.push({ code: 'HC-09', reason_code: 'SYMPTOM_AMBIGUOUS', message: 'ไม่พบรายการทักษะที่ต้องการ' });
    }

    // HC-06: Available schedule slot matching preferred or alternate slots
    const candidateSlots: { code: TimeSlotCode; preferred: boolean }[] = [
      { code: job.preferred_time_slot, preferred: true },
      ...job.alternate_time_slots
        .filter((s) => s !== job.preferred_time_slot)
        .map((code) => ({ code, preferred: false })),
    ];
    let matchedSlot: { code: TimeSlotCode; preferred: boolean } | null = null;
    for (const s of candidateSlots) {
      if (availableSlotByTech.has(`${tech.technician_id}|${s.code}`)) {
        matchedSlot = s;
        break;
      }
    }
    if (!matchedSlot) {
      if (failed.length === 0) {
        hadNonSchedulePassWithMissingSlot = true;
      }
      failed.push({
        code: 'HC-06',
        reason_code: 'NO_AVAILABLE_SLOT',
        message: `ไม่มีช่วงเวลาว่างวันที่ ${job.preferred_date}`,
      });
    }

    const workloadRatio = tech.max_active_jobs > 0 ? activeJobs / tech.max_active_jobs : 1;

    if (failed.length > 0) {
      evaluated.push({
        center_id: tech.center_id,
        center_name: center?.center_name ?? tech.center_id,
        technician_id: tech.technician_id,
        technician_name: tech.technician_name,
        passed_hard_constraints: false,
        failed_constraints: failed,
        total_score: 0,
        skill_score: 0,
        area_score: 0,
        schedule_score: 0,
        workload_score: 0,
        service_performance_score: 0,
        workload_ratio: Number(workloadRatio.toFixed(2)),
        active_jobs: activeJobs,
        max_active_jobs: tech.max_active_jobs,
        reason_codes: Array.from(new Set(failed.map((f) => f.reason_code))),
        eligible: false,
      });
      continue;
    }

    // Weighted Scoring (0-100 each)
    const reqCount = Math.max(1, job.required_skill_codes.length);
    const skillScore = Math.min(
      100,
      Math.round(74 + (skillMarginSum / (reqCount * 2)) * 16 + (certifiedMatches / reqCount) * 10),
    );
    const areaScore =
      areaCheck.specificity === 'SUBDISTRICT' ? 100 : areaCheck.specificity === 'DISTRICT' ? 82 : 60;
    const scheduleScore = matchedSlot!.preferred ? 100 : 72;
    const workloadScore = Math.max(0, Math.min(100, Math.round((1 - workloadRatio) * 100)));
    const useNeutralQuality = tech.quality_sample_count < rules.min_quality_samples;
    const perfScore = useNeutralQuality
      ? rules.neutral_quality_score
      : Math.max(0, Math.min(100, Math.round(tech.service_quality_score)));

    const totalWeight =
      rules.weights.skill_fit +
      rules.weights.area_fit +
      rules.weights.schedule_fit +
      rules.weights.workload_balance +
      rules.weights.service_performance;
    const weightNorm = totalWeight > 0 ? totalWeight : 100;
    const totalScore = Number(
      (
        (skillScore * rules.weights.skill_fit +
          areaScore * rules.weights.area_fit +
          scheduleScore * rules.weights.schedule_fit +
          workloadScore * rules.weights.workload_balance +
          perfScore * rules.weights.service_performance) /
        weightNorm
      ).toFixed(2),
    );

    const reasonCodes: string[] = ['SKILL_MATCH'];
    if (areaCheck.specificity === 'SUBDISTRICT') reasonCodes.push('AREA_MATCH_SUBDISTRICT');
    else if (areaCheck.specificity === 'DISTRICT') reasonCodes.push('AREA_MATCH_DISTRICT');
    else reasonCodes.push('AREA_MATCH_PROVINCE');
    reasonCodes.push(matchedSlot!.preferred ? 'SCHEDULE_AVAILABLE' : 'SCHEDULE_ALTERNATE');
    if (workloadRatio <= 0.5) reasonCodes.push('WORKLOAD_LOW');
    reasonCodes.push(useNeutralQuality ? 'QUALITY_SCORE_NEUTRAL' : 'QUALITY_SCORE_HIGH');

    const eligible = totalScore >= rules.min_match_score;
    if (!eligible) reasonCodes.push('BELOW_MIN_SCORE');

    // Suppress unused variable notice for date sanity
    void today;

    evaluated.push({
      center_id: tech.center_id,
      center_name: center?.center_name ?? tech.center_id,
      technician_id: tech.technician_id,
      technician_name: tech.technician_name,
      passed_hard_constraints: true,
      failed_constraints: [],
      total_score: totalScore,
      skill_score: skillScore,
      area_score: areaScore,
      schedule_score: scheduleScore,
      workload_score: workloadScore,
      service_performance_score: perfScore,
      workload_ratio: Number(workloadRatio.toFixed(2)),
      active_jobs: activeJobs,
      max_active_jobs: tech.max_active_jobs,
      matched_slot_code: matchedSlot!.code,
      matched_slot_is_preferred: matchedSlot!.preferred,
      area_specificity: areaCheck.specificity!,
      reason_codes: reasonCodes,
      eligible,
    });
  }

  // Tie-breakers (SRS Section 7.5):
  // 1) Total Score DESC
  // 2) Workload Ratio ASC
  // 3) Preferred Slot Match > Alternate
  // 4) Area Specificity DESC (Subdistrict > District > Province)
  // 5) Technician ID ASC
  const sortCandidates = (a: CandidateEvaluation, b: CandidateEvaluation) => {
    if (b.total_score !== a.total_score) return b.total_score - a.total_score;
    if (a.workload_ratio !== b.workload_ratio) return a.workload_ratio - b.workload_ratio;
    const aPref = a.matched_slot_is_preferred ? 1 : 0;
    const bPref = b.matched_slot_is_preferred ? 1 : 0;
    if (bPref !== aPref) return bPref - aPref;
    const aSpec = a.area_specificity ? SPEC_RANK[a.area_specificity] : 0;
    const bSpec = b.area_specificity ? SPEC_RANK[b.area_specificity] : 0;
    if (bSpec !== aSpec) return bSpec - aSpec;
    return a.technician_id.localeCompare(b.technician_id);
  };

  const rankedEligible = evaluated.filter((c) => c.eligible).sort(sortCandidates);
  const belowMinScore = evaluated.filter((c) => c.passed_hard_constraints && !c.eligible).sort(sortCandidates);
  const rejected = evaluated.filter((c) => !c.passed_hard_constraints);

  let outcomeStatus: 'MATCHED' | 'WAITING_FOR_AVAILABILITY' | 'NO_MATCH_AVAILABLE' = 'NO_MATCH_AVAILABLE';
  let summaryReasonCodes: string[] = [];

  if (rankedEligible.length > 0) {
    outcomeStatus = 'MATCHED';
    summaryReasonCodes = rankedEligible[0].reason_codes;
  } else if (belowMinScore.length > 0) {
    outcomeStatus = 'NO_MATCH_AVAILABLE';
    summaryReasonCodes = ['BELOW_MIN_SCORE'];
  } else if (hadNonSchedulePassWithMissingSlot) {
    outcomeStatus = 'WAITING_FOR_AVAILABILITY';
    summaryReasonCodes = ['NO_AVAILABLE_SLOT'];
  } else {
    outcomeStatus = 'NO_MATCH_AVAILABLE';
    const counts = new Map<string, number>();
    for (const r of rejected) {
      for (const f of r.failed_constraints) {
        counts.set(f.reason_code, (counts.get(f.reason_code) ?? 0) + 1);
      }
    }
    summaryReasonCodes = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([code]) => code);
    if (summaryReasonCodes.length === 0) summaryReasonCodes = ['NO_SKILL'];
  }

  return {
    rule_version: rules.rule_version,
    min_match_score: rules.min_match_score,
    selected: rankedEligible[0] ?? null,
    ranked_eligible: rankedEligible,
    below_min_score: belowMinScore,
    rejected_candidates: rejected,
    outcome_status: outcomeStatus,
    summary_reason_codes: summaryReasonCodes,
    processing_ms: Math.max(1, Date.now() - startedAt),
  };
}
