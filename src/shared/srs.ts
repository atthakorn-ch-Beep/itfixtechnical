/**
 * Shared Data Dictionary, Enums, and Thai labels aligned with SRS-ITR-001 v0.9.
 * Zero runtime dependencies so both Vite frontend and Node 22 server can import safely.
 */

export const JobStatus = {
  NEW: 'NEW',
  NEED_CUSTOMER_INFO: 'NEED_CUSTOMER_INFO',
  VALIDATED: 'VALIDATED',
  MATCHING: 'MATCHING',
  MATCHED: 'MATCHED',
  ASSIGNED: 'ASSIGNED',
  ACCEPTED: 'ACCEPTED',
  REJECTED_BY_TECH: 'REJECTED_BY_TECH',
  WAITING_FOR_AVAILABILITY: 'WAITING_FOR_AVAILABILITY',
  NO_MATCH_AVAILABLE: 'NO_MATCH_AVAILABLE',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  AUTO_RETRY: 'AUTO_RETRY',
  SYSTEM_ERROR: 'SYSTEM_ERROR',
} as const;
export type JobStatus = (typeof JobStatus)[keyof typeof JobStatus];

export const UserRole = {
  CUSTOMER: 'CUSTOMER',
  ADMIN: 'ADMIN',
  SERVICE_CENTER: 'SERVICE_CENTER',
  TECHNICIAN: 'TECHNICIAN',
  SYSTEM: 'SYSTEM',
} as const;
export type UserRole = (typeof UserRole)[keyof typeof UserRole];

export const Urgency = {
  NORMAL: 'NORMAL',
  URGENT: 'URGENT',
  CRITICAL: 'CRITICAL',
} as const;
export type Urgency = (typeof Urgency)[keyof typeof Urgency];

export const AssignmentStatus = {
  ASSIGNED: 'ASSIGNED',
  ACCEPTED: 'ACCEPTED',
  DECLINED: 'DECLINED',
  RELEASED: 'RELEASED',
  COMPLETED: 'COMPLETED',
} as const;
export type AssignmentStatus = (typeof AssignmentStatus)[keyof typeof AssignmentStatus];

export const TimeSlotCode = {
  MORNING: 'SLOT-AM',
  AFTERNOON: 'SLOT-PM',
  EVENING: 'SLOT-EV',
} as const;
export type TimeSlotCode = (typeof TimeSlotCode)[keyof typeof TimeSlotCode];

export const TIME_SLOT_META: Record<
  TimeSlotCode,
  { code: TimeSlotCode; label: string; start: string; end: string }
> = {
  'SLOT-AM': { code: 'SLOT-AM', label: 'ช่วงเช้า (09:00–12:00)', start: '09:00', end: '12:00' },
  'SLOT-PM': { code: 'SLOT-PM', label: 'ช่วงบ่าย (13:00–16:30)', start: '13:00', end: '16:30' },
  'SLOT-EV': { code: 'SLOT-EV', label: 'ช่วงเย็น (17:00–19:30)', start: '17:00', end: '19:30' },
};

export const JOB_STATUS_LABEL: Record<JobStatus, string> = {
  NEW: 'รับคำขอใหม่',
  NEED_CUSTOMER_INFO: 'รอข้อมูลเพิ่มเติมจากลูกค้า',
  VALIDATED: 'ผ่านการตรวจสอบแล้ว',
  MATCHING: 'กำลังค้นหาช่างอัตโนมัติ',
  MATCHED: 'พบช่างที่ผ่านเกณฑ์',
  ASSIGNED: 'มอบหมายช่างแล้ว',
  ACCEPTED: 'ช่างตอบรับงานแล้ว',
  REJECTED_BY_TECH: 'ช่างปฏิเสธงาน',
  WAITING_FOR_AVAILABILITY: 'รอช่วงเวลาว่างทางเลือก',
  NO_MATCH_AVAILABLE: 'ไม่พบผู้ให้บริการที่ตรงเงื่อนไข',
  IN_PROGRESS: 'กำลังดำเนินการซ่อม',
  COMPLETED: 'ปิดงานเรียบร้อย',
  CANCELLED: 'ยกเลิกงาน',
  AUTO_RETRY: 'รอมอบหมายช่างลำดับถัดไป',
  SYSTEM_ERROR: 'ระบบขัดข้องชั่วคราว',
};

export const JOB_STATUS_TONE: Record<JobStatus, 'navy' | 'teal' | 'amber' | 'crimson' | 'slate'> = {
  NEW: 'navy',
  NEED_CUSTOMER_INFO: 'amber',
  VALIDATED: 'navy',
  MATCHING: 'navy',
  MATCHED: 'teal',
  ASSIGNED: 'navy',
  ACCEPTED: 'teal',
  REJECTED_BY_TECH: 'crimson',
  WAITING_FOR_AVAILABILITY: 'amber',
  NO_MATCH_AVAILABLE: 'crimson',
  IN_PROGRESS: 'teal',
  COMPLETED: 'teal',
  CANCELLED: 'slate',
  AUTO_RETRY: 'amber',
  SYSTEM_ERROR: 'crimson',
};

export const URGENCY_LABEL: Record<Urgency, string> = {
  NORMAL: 'ปกติ (SLA 24 ชม.)',
  URGENT: 'เร่งด่วน (SLA 8 ชม.)',
  CRITICAL: 'วิกฤต (SLA 4 ชม.)',
};

export const REASON_CODE_LABEL: Record<string, string> = {
  SKILL_MATCH: 'มีทักษะจำเป็นครบตามงาน',
  AREA_MATCH_SUBDISTRICT: 'พื้นที่ให้บริการตรงระดับตำบล/แขวง',
  AREA_MATCH_DISTRICT: 'พื้นที่ให้บริการตรงระดับอำเภอ/เขต',
  AREA_MATCH_PROVINCE: 'พื้นที่ให้บริการครอบคลุมระดับจังหวัด',
  SCHEDULE_AVAILABLE: 'มีช่วงเวลาว่างตรงกับที่ลูกค้าระบุ',
  SCHEDULE_ALTERNATE: 'ใช้ช่วงเวลาสำรองที่ลูกค้ายินยอม',
  WORKLOAD_LOW: 'มีภาระงานคงค้างต่ำเทียบความจุ',
  QUALITY_SCORE_HIGH: 'คะแนนคุณภาพบริการสูงกว่าเกณฑ์',
  QUALITY_SCORE_NEUTRAL: 'ใช้ค่าคะแนนเริ่มต้น (ข้อมูลตัวอย่างยังไม่ครบ)',
  NO_SKILL: 'ไม่มีช่างที่มีทักษะตรงหรือระดับต่ำกว่าเกณฑ์',
  OUT_OF_AREA: 'ไม่มีศูนย์บริการรับผิดชอบพื้นที่นี้',
  NO_AVAILABLE_SLOT: 'ไม่มีช่วงเวลาว่างตรงกับนัดหมาย',
  CAPACITY_FULL: 'ช่างมีจำนวนงานเต็มความจุแล้ว',
  BELOW_MIN_SCORE: 'คะแนนรวมต่ำกว่าเกณฑ์ขั้นต่ำ',
  CENTER_INACTIVE: 'ศูนย์บริการปิดใช้งานหรือถูกระงับ',
  TECH_INACTIVE: 'ช่างไม่พร้อมปฏิบัติงานหรือถูกระงับ',
  EQUIPMENT_UNSUPPORTED: 'ศูนย์บริการไม่รองรับประเภทอุปกรณ์นี้',
  SYMPTOM_AMBIGUOUS: 'อาการเสียยังไม่ชัดเจน ต้องระบุเพิ่มเติม',
  TIMEOUT_NO_RESPONSE: 'ช่างไม่ตอบรับภายในเวลาที่กำหนด',
  PREVIOUSLY_DECLINED: 'ช่างปฏิเสธงานนี้ไปแล้วในรอบก่อนหน้า',
  MAX_RETRY_REACHED: 'ครบจำนวนครั้งการลองมอบหมายอัตโนมัติสูงสุด',
};

export const DECLINE_REASON_OPTIONS: { code: string; label: string }[] = [
  { code: 'OUT_OF_CAPACITY', label: 'ติดงานเร่งด่วนอื่น / กำลังงานไม่พอ' },
  { code: 'TRAVEL_CONSTRAINT', label: 'ข้อจำกัดการเดินทางในพื้นที่/เวลา' },
  { code: 'PARTS_UNAVAILABLE', label: 'ขาดอะไหล่หรือเครื่องมือเฉพาะทาง' },
  { code: 'SKILL_MISMATCH', label: 'อาการหน้างานอยู่นอกเหนือความถนัด' },
  { code: 'PERSONAL_LEAVE', label: 'ลาฉุกเฉิน / เหตุจำเป็นส่วนตัว' },
];

export const ROLE_LABEL: Record<UserRole, string> = {
  CUSTOMER: 'ลูกค้า',
  ADMIN: 'ผู้ดูแลระบบ',
  SERVICE_CENTER: 'ศูนย์บริการ',
  TECHNICIAN: 'ช่างออนไซต์',
  SYSTEM: 'ระบบอัตโนมัติ',
};

export interface CustomerRecord {
  customer_id: string;
  customer_type: 'INDIVIDUAL' | 'COMPANY';
  customer_name: string;
  company_name?: string;
  contact_name?: string;
  phone: string;
  email?: string;
  created_at: string;
  status: 'ACTIVE' | 'INACTIVE' | 'BLOCKED';
}

export interface EquipmentTypeRecord {
  equipment_type_id: string;
  equipment_type_name: string;
  service_type_code: string;
  default_skill_codes: string[];
  active: boolean;
  description: string;
}

export interface SymptomCatalogRecord {
  symptom_code: string;
  equipment_type_id: string;
  symptom_label: string;
  required_skill_codes: string[];
  ambiguous: boolean;
  clarification_prompt?: string;
  active: boolean;
}

export interface SkillCatalogRecord {
  skill_code: string;
  skill_name: string;
  equipment_type_id: string;
  minimum_skill_level: number;
  active: boolean;
}

export interface ServiceCenterRecord {
  center_id: string;
  center_name: string;
  contact_phone: string;
  province_code: string;
  district_code: string;
  address: string;
  supported_equipment_types: string[];
  status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';
  created_at: string;
}

export interface TechnicianRecord {
  technician_id: string;
  center_id: string;
  technician_name: string;
  phone: string;
  max_active_jobs: number;
  status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' | 'ON_LEAVE';
  service_quality_score: number;
  quality_sample_count: number;
}

export interface TechnicianSkillRecord {
  technician_skill_id: string;
  technician_id: string;
  skill_code: string;
  skill_level: number;
  certified: boolean;
  valid_until?: string;
  active: boolean;
}

export interface ServiceAreaRecord {
  service_area_id: string;
  center_id: string;
  province_code: string;
  district_code?: string;
  subdistrict_code?: string;
  area_priority: number;
  active: boolean;
}

export interface TechnicianScheduleRecord {
  schedule_id: string;
  technician_id: string;
  work_date: string;
  slot_code: TimeSlotCode;
  slot_start: string;
  slot_end: string;
  capacity: number;
  booked_count: number;
  availability_status: 'AVAILABLE' | 'FULL' | 'BLOCKED' | 'OFF';
  updated_at: string;
}

export interface MatchingRuleConfig {
  rule_version: string;
  weights: {
    skill_fit: number;
    area_fit: number;
    schedule_fit: number;
    workload_balance: number;
    service_performance: number;
  };
  min_match_score: number;
  neutral_quality_score: number;
  min_quality_samples: number;
  response_timeout_minutes: number;
  max_candidate_attempts: number;
  max_technical_retries: number;
  no_match_recheck_minutes: number;
  effective_from: string;
  updated_by: string;
  change_note: string;
}

export interface RepairJobRecord {
  job_id: string;
  idempotency_key: string;
  customer_id: string;
  equipment_type_id: string;
  brand?: string;
  model?: string;
  serial_no?: string;
  symptom_code: string;
  symptom_detail: string;
  required_skill_codes: string[];
  province_code: string;
  district_code: string;
  subdistrict_code?: string;
  address_detail: string;
  latitude_longitude?: string;
  preferred_date: string;
  preferred_time_slot: TimeSlotCode;
  alternate_time_slots: TimeSlotCode[];
  urgency: Urgency;
  job_status: JobStatus;
  validation_errors?: string[];
  reason_codes?: string[];
  active_assignment_id?: string;
  matched_rule_version?: string;
  resolution_note?: string;
  created_at: string;
  updated_at: string;
}

export interface JobAssignmentRecord {
  assignment_id: string;
  job_id: string;
  center_id: string;
  technician_id: string;
  match_score: number;
  skill_score: number;
  area_score: number;
  schedule_score: number;
  workload_score: number;
  service_performance_score: number;
  area_specificity: 'SUBDISTRICT' | 'DISTRICT' | 'PROVINCE';
  booked_slot_code: TimeSlotCode;
  booked_date: string;
  reason_codes: string[];
  rule_version: string;
  assignment_status: AssignmentStatus;
  idempotency_key: string;
  assigned_at: string;
  response_due_at?: string;
  accepted_at?: string;
  completed_at?: string;
  decline_reason_code?: string;
  decline_note?: string;
  retry_count: number;
}

export interface SystemLogRecord {
  log_id: string;
  event_type: string;
  entity_type: string;
  entity_id: string;
  actor_type: UserRole;
  actor_id: string;
  event_time: string;
  result: 'SUCCESS' | 'FAILED' | 'RETRIED';
  reason_code?: string;
  correlation_id: string;
  detail?: Record<string, unknown>;
}

export interface NotificationLogRecord {
  notification_id: string;
  job_id: string;
  recipient_type: 'CUSTOMER' | 'SERVICE_CENTER' | 'TECHNICIAN';
  recipient_id: string;
  channel: 'IN_APP' | 'EMAIL' | 'SMS' | 'LINE';
  template_code: string;
  summary: string;
  delivery_status: 'QUEUED' | 'SENT' | 'FAILED' | 'READ';
  sent_at: string;
}

export interface CandidateEvaluation {
  center_id: string;
  center_name: string;
  technician_id: string;
  technician_name: string;
  passed_hard_constraints: boolean;
  failed_constraints: { code: string; reason_code: string; message: string }[];
  total_score: number;
  skill_score: number;
  area_score: number;
  schedule_score: number;
  workload_score: number;
  service_performance_score: number;
  workload_ratio: number;
  active_jobs: number;
  max_active_jobs: number;
  matched_slot_code?: TimeSlotCode;
  matched_slot_is_preferred?: boolean;
  area_specificity?: 'SUBDISTRICT' | 'DISTRICT' | 'PROVINCE';
  reason_codes: string[];
  eligible: boolean;
}

export interface MatchEvaluationResult {
  rule_version: string;
  min_match_score: number;
  selected: CandidateEvaluation | null;
  ranked_eligible: CandidateEvaluation[];
  below_min_score: CandidateEvaluation[];
  rejected_candidates: CandidateEvaluation[];
  outcome_status: 'MATCHED' | 'WAITING_FOR_AVAILABILITY' | 'NO_MATCH_AVAILABLE';
  summary_reason_codes: string[];
  processing_ms: number;
}

export interface ThaiProvince {
  code: string;
  name: string;
  districts: {
    code: string;
    name: string;
    subdistricts: { code: string; name: string }[];
  }[];
}

export const THAI_AREAS: ThaiProvince[] = [
  {
    code: '10',
    name: 'กรุงเทพมหานคร',
    districts: [
      {
        code: '1004',
        name: 'บางรัก',
        subdistricts: [
          { code: '100401', name: 'มหาพฤฒาราม' },
          { code: '100402', name: 'สีลม' },
          { code: '100403', name: 'สุริยวงศ์' },
        ],
      },
      {
        code: '1007',
        name: 'ปทุมวัน',
        subdistricts: [
          { code: '100701', name: 'รองเมือง' },
          { code: '100702', name: 'วังใหม่' },
          { code: '100703', name: 'ปทุมวัน' },
          { code: '100704', name: 'ลุมพินี' },
        ],
      },
      {
        code: '1028',
        name: 'สาทร',
        subdistricts: [
          { code: '102801', name: 'ทุ่งวัดดอน' },
          { code: '102802', name: 'ยานนาวา' },
          { code: '102803', name: 'ทุ่งมหาเมฆ' },
        ],
      },
      {
        code: '1030',
        name: 'จตุจักร',
        subdistricts: [
          { code: '103001', name: 'ลาดยาว' },
          { code: '103002', name: 'เสนานิคม' },
          { code: '103004', name: 'จอมพล' },
          { code: '103005', name: 'จตุจักร' },
        ],
      },
      {
        code: '1039',
        name: 'วัฒนา',
        subdistricts: [
          { code: '103901', name: 'คลองเตยเหนือ' },
          { code: '103902', name: 'คลองตันเหนือ' },
          { code: '103903', name: 'พระโขนงเหนือ' },
        ],
      },
    ],
  },
  {
    code: '12',
    name: 'นนทบุรี',
    districts: [
      {
        code: '1201',
        name: 'เมืองนนทบุรี',
        subdistricts: [
          { code: '120101', name: 'สวนใหญ่' },
          { code: '120102', name: 'ตลาดขวัญ' },
          { code: '120103', name: 'บางเขน' },
        ],
      },
      {
        code: '1206',
        name: 'ปากเกร็ด',
        subdistricts: [
          { code: '120601', name: 'ปากเกร็ด' },
          { code: '120604', name: 'บ้านใหม่' },
          { code: '120606', name: 'คลองเกลือ' },
        ],
      },
    ],
  },
  {
    code: '11',
    name: 'สมุทรปราการ',
    districts: [
      {
        code: '1101',
        name: 'เมืองสมุทรปราการ',
        subdistricts: [
          { code: '110101', name: 'ปากน้ำ' },
          { code: '110102', name: 'สำโรงเหนือ' },
        ],
      },
      {
        code: '1103',
        name: 'บางพลี',
        subdistricts: [
          { code: '110301', name: 'บางพลีใหญ่' },
          { code: '110302', name: 'บางแก้ว' },
        ],
      },
    ],
  },
  {
    code: '50',
    name: 'เชียงใหม่ (นอกพื้นที่นำร่อง)',
    districts: [
      {
        code: '5001',
        name: 'เมืองเชียงใหม่',
        subdistricts: [{ code: '500101', name: 'ศรีภูมิ' }],
      },
    ],
  },
];

export function resolveAreaName(
  provinceCode?: string,
  districtCode?: string,
  subdistrictCode?: string,
): string {
  if (!provinceCode) return '-';
  const prov = THAI_AREAS.find((p) => p.code === provinceCode);
  if (!prov) return provinceCode;
  if (!districtCode) return prov.name;
  const dist = prov.districts.find((d) => d.code === districtCode);
  if (!dist) return `${prov.name}`;
  if (!subdistrictCode) return `${dist.name}, ${prov.name}`;
  const sub = dist.subdistricts.find((s) => s.code === subdistrictCode);
  return sub ? `${sub.name}, ${dist.name}, ${prov.name}` : `${dist.name}, ${prov.name}`;
}

export function maskPhone(phone?: string): string {
  if (!phone) return '-';
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 3)}-xxx-${digits.slice(-4)}`;
}

export function maskEmail(email?: string): string {
  if (!email || !email.includes('@')) return '-';
  const [name, domain] = email.split('@');
  if (name.length <= 2) return `*@${domain}`;
  return `${name.slice(0, 2)}***@${domain}`;
}
