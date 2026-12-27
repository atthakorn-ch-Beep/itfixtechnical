/**
 * Data Access Layer & Serialized Store Adapter (SRS-ITR-001 Section 8 & NFR-09).
 * Provides a clean repository layer mimicking Google Sheets worksheets + serialized write queue.
 * Ready to swap to GoogleSheetsAdapter when server-side env credentials are supplied.
 */

import crypto from 'node:crypto';
import type {
  CustomerRecord,
  EquipmentTypeRecord,
  JobAssignmentRecord,
  MatchingRuleConfig,
  NotificationLogRecord,
  RepairJobRecord,
  ServiceAreaRecord,
  ServiceCenterRecord,
  SkillCatalogRecord,
  SymptomCatalogRecord,
  SystemLogRecord,
  TechnicianRecord,
  TechnicianScheduleRecord,
  TechnicianSkillRecord,
  TimeSlotCode,
  UserRole,
} from '../src/shared/srs.ts';
import type { SystemUserRecord } from './auth.ts';
import type { PostgresPersistence } from './db.ts';
import type { MatchingDataset } from './matching.ts';
import { dispatchExternalNotification } from './notifications.ts';

export interface FullStoreState {
  idCounters: Record<string, number>;
  customers: CustomerRecord[];
  equipmentTypes: EquipmentTypeRecord[];
  symptoms: SymptomCatalogRecord[];
  skills: SkillCatalogRecord[];
  centers: ServiceCenterRecord[];
  technicians: TechnicianRecord[];
  technicianSkills: TechnicianSkillRecord[];
  serviceAreas: ServiceAreaRecord[];
  schedules: TechnicianScheduleRecord[];
  ruleHistory: MatchingRuleConfig[];
  jobs: RepairJobRecord[];
  assignments: JobAssignmentRecord[];
  users: SystemUserRecord[];
  systemLogs: SystemLogRecord[];
  notificationLogs: NotificationLogRecord[];
}

export interface GoogleSheetsStatus {
  mode: 'memory-serialized' | 'google-sheets';
  configured: boolean;
  spreadsheetIdSet: boolean;
  serviceAccountSet: boolean;
  worksheets: string[];
}

function addDays(base: Date, days: number): string {
  const d = new Date(base.getTime());
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3600 * 1000).toISOString();
}

function minsAgo(mins: number): string {
  return new Date(Date.now() - mins * 60 * 1000).toISOString();
}

function minsFromNow(mins: number): string {
  return new Date(Date.now() + mins * 60 * 1000).toISOString();
}

export const SRS_WORKSHEETS = [
  'Customers',
  'Repair_Jobs',
  'Equipment_Types',
  'Symptom_Catalog',
  'Service_Centers',
  'Technicians',
  'Skill_Catalog',
  'Technician_Skills',
  'Service_Areas',
  'Technician_Schedule',
  'Matching_Rules',
  'Job_Assignments',
  'System_Users',
  'System_Logs',
  'Notification_Logs',
];

export class RepairPlatformStore {
  public customers: CustomerRecord[] = [];
  public equipmentTypes: EquipmentTypeRecord[] = [];
  public symptoms: SymptomCatalogRecord[] = [];
  public skills: SkillCatalogRecord[] = [];
  public centers: ServiceCenterRecord[] = [];
  public technicians: TechnicianRecord[] = [];
  public technicianSkills: TechnicianSkillRecord[] = [];
  public serviceAreas: ServiceAreaRecord[] = [];
  public schedules: TechnicianScheduleRecord[] = [];
  public ruleHistory: MatchingRuleConfig[] = [];
  public jobs: RepairJobRecord[] = [];
  public assignments: JobAssignmentRecord[] = [];
  public users: SystemUserRecord[] = [];
  public systemLogs: SystemLogRecord[] = [];
  public notificationLogs: NotificationLogRecord[] = [];

  private idCounters: Record<string, number> = {
    CUS: 10,
    JOB: 10,
    CTR: 4,
    TEC: 8,
    ASN: 10,
    SA: 12,
    TSK: 30,
    SCH: 200,
    LOG: 50,
    NTF: 50,
    USR: 10,
  };

  // Serialized mutex queue simulating single-instance Railway worker lock over Google Sheets
  private writeChain: Promise<unknown> = Promise.resolve();
  private db: PostgresPersistence | null = null;
  private persistQueued = false;
  private seeding = false;

  constructor() {
    this.seeding = true;
    this.seed();
    this.seeding = false;
  }

  public getPersistenceMode(): 'postgres' | 'memory-serialized' {
    return this.db ? 'postgres' : 'memory-serialized';
  }

  public exportFullState(): FullStoreState {
    return {
      idCounters: { ...this.idCounters },
      customers: this.customers,
      equipmentTypes: this.equipmentTypes,
      symptoms: this.symptoms,
      skills: this.skills,
      centers: this.centers,
      technicians: this.technicians,
      technicianSkills: this.technicianSkills,
      serviceAreas: this.serviceAreas,
      schedules: this.schedules,
      ruleHistory: this.ruleHistory,
      jobs: this.jobs,
      assignments: this.assignments,
      users: this.users,
      systemLogs: this.systemLogs,
      notificationLogs: this.notificationLogs,
    };
  }

  public hydrateFullState(state: Partial<FullStoreState>): void {
    if (state.idCounters) this.idCounters = { ...this.idCounters, ...state.idCounters };
    if (Array.isArray(state.customers)) this.customers = state.customers;
    if (Array.isArray(state.equipmentTypes)) this.equipmentTypes = state.equipmentTypes;
    if (Array.isArray(state.symptoms)) this.symptoms = state.symptoms;
    if (Array.isArray(state.skills)) this.skills = state.skills;
    if (Array.isArray(state.centers)) this.centers = state.centers;
    if (Array.isArray(state.technicians)) this.technicians = state.technicians;
    if (Array.isArray(state.technicianSkills)) this.technicianSkills = state.technicianSkills;
    if (Array.isArray(state.serviceAreas)) this.serviceAreas = state.serviceAreas;
    if (Array.isArray(state.schedules)) this.schedules = state.schedules;
    if (Array.isArray(state.ruleHistory)) this.ruleHistory = state.ruleHistory;
    if (Array.isArray(state.jobs)) this.jobs = state.jobs;
    if (Array.isArray(state.assignments)) this.assignments = state.assignments;
    if (Array.isArray(state.users)) this.users = state.users;
    if (Array.isArray(state.systemLogs)) this.systemLogs = state.systemLogs;
    if (Array.isArray(state.notificationLogs)) this.notificationLogs = state.notificationLogs;
  }

  public async initPersistence(db: PostgresPersistence): Promise<'hydrated' | 'seeded'> {
    this.db = db;
    const saved = await db.loadState<FullStoreState>();
    if (saved) {
      this.hydrateFullState(saved);
      return 'hydrated';
    }
    await db.saveState(this.exportFullState());
    return 'seeded';
  }

  public persistIfEnabled(): void {
    if (!this.db || this.persistQueued) return;
    this.persistQueued = true;
    const db = this.db;
    this.writeChain = this.writeChain
      .then(async () => {
        this.persistQueued = false;
        await db.saveState(this.exportFullState());
      })
      .catch((err) => {
        this.persistQueued = false;
        console.error('[store] failed to persist state:', err);
      });
  }

  public runSerialized<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = async () => {
      const result = await fn();
      if (this.db) {
        await this.db.saveState(this.exportFullState());
      }
      return result;
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  public nextId(prefix: keyof RepairPlatformStore['idCounters'], pad = 6): string {
    const val = (this.idCounters[prefix] ?? 0) + 1;
    this.idCounters[prefix] = val;
    return `${prefix}-${String(val).padStart(pad, '0')}`;
  }

  public getActiveRules(): MatchingRuleConfig {
    return this.ruleHistory[0];
  }

  public getGoogleSheetsStatus(): GoogleSheetsStatus {
    const spreadsheetIdSet = Boolean(process.env.GOOGLE_SHEETS_SPREADSHEET_ID?.trim());
    const serviceAccountSet = Boolean(
      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim() &&
        process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.trim(),
    );
    const configured = spreadsheetIdSet && serviceAccountSet;
    return {
      mode: configured && process.env.DATA_STORE_MODE === 'google-sheets' ? 'google-sheets' : 'memory-serialized',
      configured,
      spreadsheetIdSet,
      serviceAccountSet,
      worksheets: SRS_WORKSHEETS,
    };
  }

  public getActiveJobsCountByTech(): Record<string, number> {
    const activeStatuses = new Set(['ASSIGNED', 'ACCEPTED', 'IN_PROGRESS']);
    const activeAssignments = new Map<string, JobAssignmentRecord>();
    for (const asn of this.assignments) {
      if (asn.assignment_status === 'ASSIGNED' || asn.assignment_status === 'ACCEPTED') {
        activeAssignments.set(asn.assignment_id, asn);
      }
    }
    const counts: Record<string, number> = {};
    for (const job of this.jobs) {
      if (!activeStatuses.has(job.job_status) || !job.active_assignment_id) continue;
      const asn = activeAssignments.get(job.active_assignment_id);
      if (asn) {
        counts[asn.technician_id] = (counts[asn.technician_id] ?? 0) + 1;
      }
    }
    return counts;
  }

  public buildMatchingDataset(): MatchingDataset {
    return {
      equipmentTypes: this.equipmentTypes,
      symptoms: this.symptoms,
      skills: this.skills,
      centers: this.centers,
      serviceAreas: this.serviceAreas,
      technicians: this.technicians,
      technicianSkills: this.technicianSkills,
      schedules: this.schedules,
      activeJobsByTech: this.getActiveJobsCountByTech(),
      rules: this.getActiveRules(),
    };
  }

  public addLog(entry: {
    event_type: string;
    entity_type: string;
    entity_id: string;
    actor_type: UserRole;
    actor_id: string;
    result: 'SUCCESS' | 'FAILED' | 'RETRIED';
    reason_code?: string;
    correlation_id?: string;
    detail?: Record<string, unknown>;
  }): SystemLogRecord {
    const log: SystemLogRecord = {
      log_id: this.nextId('LOG'),
      event_type: entry.event_type,
      entity_type: entry.entity_type,
      entity_id: entry.entity_id,
      actor_type: entry.actor_type,
      actor_id: entry.actor_id,
      event_time: new Date().toISOString(),
      result: entry.result,
      reason_code: entry.reason_code,
      correlation_id: entry.correlation_id ?? `cor-${crypto.randomBytes(4).toString('hex')}`,
      detail: entry.detail,
    };
    this.systemLogs.unshift(log);
    if (this.systemLogs.length > 300) this.systemLogs.length = 300;
    return log;
  }

  public addNotification(entry: {
    job_id: string;
    recipient_type: 'CUSTOMER' | 'SERVICE_CENTER' | 'TECHNICIAN';
    recipient_id: string;
    channel: 'IN_APP' | 'EMAIL' | 'SMS' | 'LINE';
    template_code: string;
    summary: string;
  }): NotificationLogRecord {
    const note: NotificationLogRecord = {
      notification_id: this.nextId('NTF'),
      job_id: entry.job_id,
      recipient_type: entry.recipient_type,
      recipient_id: entry.recipient_id,
      channel: entry.channel,
      template_code: entry.template_code,
      summary: entry.summary,
      delivery_status: 'SENT',
      sent_at: new Date().toISOString(),
    };
    this.notificationLogs.unshift(note);
    if (this.notificationLogs.length > 200) this.notificationLogs.length = 200;
    if (!this.seeding) {
      dispatchExternalNotification(note).catch(() => undefined);
    }
    return note;
  }

  public findAdminClaimedUser(): SystemUserRecord | undefined {
    return this.users.find((u) => u.role === 'ADMIN' && u.active);
  }

  public exportSnapshot() {
    // Strip password hashes from exported backup
    return {
      exported_at: new Date().toISOString(),
      schema_version: 'SRS-ITR-001-v0.9',
      rule_version: this.getActiveRules().rule_version,
      counts: {
        customers: this.customers.length,
        jobs: this.jobs.length,
        assignments: this.assignments.length,
        centers: this.centers.length,
        technicians: this.technicians.length,
        logs: this.systemLogs.length,
      },
      data: {
        Customers: this.customers,
        Repair_Jobs: this.jobs,
        Equipment_Types: this.equipmentTypes,
        Symptom_Catalog: this.symptoms,
        Service_Centers: this.centers,
        Technicians: this.technicians,
        Skill_Catalog: this.skills,
        Technician_Skills: this.technicianSkills,
        Service_Areas: this.serviceAreas,
        Technician_Schedule: this.schedules,
        Matching_Rules: this.ruleHistory,
        Job_Assignments: this.assignments,
        System_Logs: this.systemLogs,
        Notification_Logs: this.notificationLogs,
      },
    };
  }

  public resetForTest(): void {
    this.schedules = [];
    this.users = [];
    this.systemLogs = [];
    this.notificationLogs = [];
    this.idCounters = {
      CUS: 10,
      JOB: 10,
      CTR: 4,
      TEC: 8,
      ASN: 10,
      SA: 12,
      TSK: 30,
      SCH: 200,
      LOG: 50,
      NTF: 50,
      USR: 10,
    };
    this.seeding = true;
    this.seed();
    this.seeding = false;
  }

  private seed(): void {
    const today = new Date();
    const d0 = addDays(today, 0);
    const d1 = addDays(today, 1);
    const d2 = addDays(today, 2);
    const d3 = addDays(today, 3);

    this.equipmentTypes = [
      {
        equipment_type_id: 'EQ-001',
        equipment_type_name: 'แล็ปท็อป / โน้ตบุ๊ก (Laptop)',
        service_type_code: 'COMPUTE_MOBILE',
        default_skill_codes: ['SK-LAPTOP-HW'],
        active: true,
        description: 'โน้ตบุ๊กองค์กร ซ่อมเมนบอร์ด หน้าจอ แบตเตอรี่ ระบบปฏิบัติการ',
      },
      {
        equipment_type_id: 'EQ-002',
        equipment_type_name: 'เครื่องพิมพ์ / มัลติฟังก์ชัน (Printer)',
        service_type_code: 'PRINT_SERVICE',
        default_skill_codes: ['SK-PRINTER-HW'],
        active: true,
        description: 'เลเซอร์พรินเตอร์ อิงค์เจ็ท เครื่องถ่ายเอกสารเครือข่าย',
      },
      {
        equipment_type_id: 'EQ-003',
        equipment_type_name: 'อุปกรณ์เครือข่าย (Router / Switch / AP)',
        service_type_code: 'NETWORK_INFRA',
        default_skill_codes: ['SK-NET-LAN'],
        active: true,
        description: 'Managed Switch, Access Point, Firewall และสายสัญญาณ',
      },
      {
        equipment_type_id: 'EQ-004',
        equipment_type_name: 'เครื่องแม่ข่าย / UPS (Server & Power)',
        service_type_code: 'ENTERPRISE_SERVER',
        default_skill_codes: ['SK-SERVER-HW'],
        active: true,
        description: 'Rack/Tower Server, RAID Storage และเครื่องสำรองไฟ',
      },
    ];

    this.skills = [
      { skill_code: 'SK-LAPTOP-HW', skill_name: 'ซ่อมฮาร์ดแวร์โน้ตบุ๊ก', equipment_type_id: 'EQ-001', minimum_skill_level: 2, active: true },
      { skill_code: 'SK-OS-WINMAC', skill_name: 'แก้ไขระบบปฏิบัติการ Windows/macOS', equipment_type_id: 'EQ-001', minimum_skill_level: 2, active: true },
      { skill_code: 'SK-PRINTER-HW', skill_name: 'ซ่อมกลไกและหัวพิมพ์เครื่องพิมพ์', equipment_type_id: 'EQ-002', minimum_skill_level: 2, active: true },
      { skill_code: 'SK-NET-LAN', skill_name: 'ติดตั้งและตรวจสอบ LAN/Switch/Wi-Fi', equipment_type_id: 'EQ-003', minimum_skill_level: 3, active: true },
      { skill_code: 'SK-NET-FW', skill_name: 'ตั้งค่า Firewall / VPN องค์กร', equipment_type_id: 'EQ-003', minimum_skill_level: 3, active: true },
      { skill_code: 'SK-SERVER-HW', skill_name: 'ซ่อมแซม Server / RAID / UPS', equipment_type_id: 'EQ-004', minimum_skill_level: 4, active: true },
    ];

    this.symptoms = [
      {
        symptom_code: 'BOOT_FAILURE',
        equipment_type_id: 'EQ-001',
        symptom_label: 'เปิดเครื่องไม่ติด / ไฟไม่เข้า',
        required_skill_codes: ['SK-LAPTOP-HW'],
        ambiguous: false,
        active: true,
      },
      {
        symptom_code: 'DISPLAY_FAULT',
        equipment_type_id: 'EQ-001',
        symptom_label: 'หน้าจอดับ / จอกระพริบ / เส้นขึ้นจอ',
        required_skill_codes: ['SK-LAPTOP-HW'],
        ambiguous: false,
        active: true,
      },
      {
        symptom_code: 'OS_CRASH',
        equipment_type_id: 'EQ-001',
        symptom_label: 'จอฟ้า / บูตวน / เข้า Windows ไม่ได้',
        required_skill_codes: ['SK-OS-WINMAC'],
        ambiguous: false,
        active: true,
      },
      {
        symptom_code: 'LAPTOP_OTHER',
        equipment_type_id: 'EQ-001',
        symptom_label: 'อาการอื่นๆ (ต้องอธิบายเพิ่มเติม)',
        required_skill_codes: ['SK-LAPTOP-HW'],
        ambiguous: true,
        clarification_prompt: 'กรุณาระบุอาการที่พบ ข้อความแจ้งเตือน หรือเหตุการณ์ก่อนเครื่องมีปัญหาอย่างน้อย 15 ตัวอักษร',
        active: true,
      },
      {
        symptom_code: 'PAPER_JAM',
        equipment_type_id: 'EQ-002',
        symptom_label: 'กระดาษติดบ่อย / ลูกกลิ้งไม่ดึงกระดาษ',
        required_skill_codes: ['SK-PRINTER-HW'],
        ambiguous: false,
        active: true,
      },
      {
        symptom_code: 'PRINT_QUALITY',
        equipment_type_id: 'EQ-002',
        symptom_label: 'งานพิมพ์เป็นเส้น / สีเพี้ยน / จาง',
        required_skill_codes: ['SK-PRINTER-HW'],
        ambiguous: false,
        active: true,
      },
      {
        symptom_code: 'LAN_OUTAGE',
        equipment_type_id: 'EQ-003',
        symptom_label: 'อินเทอร์เน็ตล่ม / Switch ไม่จ่ายสัญญาณ',
        required_skill_codes: ['SK-NET-LAN'],
        ambiguous: false,
        active: true,
      },
      {
        symptom_code: 'VPN_FIREWALL',
        equipment_type_id: 'EQ-003',
        symptom_label: 'เชื่อมต่อ VPN ไม่ได้ / Firewall บล็อกระบบ',
        required_skill_codes: ['SK-NET-LAN', 'SK-NET-FW'],
        ambiguous: false,
        active: true,
      },
      {
        symptom_code: 'RAID_DEGRADED',
        equipment_type_id: 'EQ-004',
        symptom_label: 'ฮาร์ดดิสก์ RAID เสียหาย / ไฟเตือนกระพริบ',
        required_skill_codes: ['SK-SERVER-HW'],
        ambiguous: false,
        active: true,
      },
      {
        symptom_code: 'UPS_FAILURE',
        equipment_type_id: 'EQ-004',
        symptom_label: 'UPS แบตเตอรี่เสื่อม / ไม่สำรองไฟ',
        required_skill_codes: ['SK-SERVER-HW'],
        ambiguous: false,
        active: true,
      },
    ];

    this.centers = [
      {
        center_id: 'CTR-000001',
        center_name: 'ศูนย์บริการสีลม–สาทร (BKK Central)',
        contact_phone: '02-631-1040',
        province_code: '10',
        district_code: '1004',
        address: '88 อาคารสีลมคอมเพล็กซ์ ชั้น 14 เขตบางรัก กรุงเทพฯ 10500',
        supported_equipment_types: ['EQ-001', 'EQ-002', 'EQ-003', 'EQ-004'],
        status: 'ACTIVE',
        created_at: hoursAgo(720),
      },
      {
        center_id: 'CTR-000002',
        center_name: 'ศูนย์บริการจตุจักร–ลาดพร้าว (BKK North)',
        contact_phone: '02-512-2090',
        province_code: '10',
        district_code: '1030',
        address: '215 ถ.พหลโยธิน แขวงจอมพล เขตจตุจักร กรุงเทพฯ 10900',
        supported_equipment_types: ['EQ-001', 'EQ-002', 'EQ-003'],
        status: 'ACTIVE',
        created_at: hoursAgo(650),
      },
      {
        center_id: 'CTR-000003',
        center_name: 'ศูนย์บริการนนทบุรี–ปากเกร็ด (Metro West)',
        contact_phone: '02-960-4410',
        province_code: '12',
        district_code: '1206',
        address: '54 ถ.แจ้งวัฒนะ ต.คลองเกลือ อ.ปากเกร็ด นนทบุรี 11120',
        supported_equipment_types: ['EQ-001', 'EQ-002'],
        status: 'ACTIVE',
        created_at: hoursAgo(480),
      },
      {
        center_id: 'CTR-000004',
        center_name: 'ศูนย์บริการบางพลี–สมุทรปราการ (East Hub)',
        contact_phone: '02-316-7780',
        province_code: '11',
        district_code: '1103',
        address: '101 ถ.บางนา-ตราด ต.บางแก้ว อ.บางพลี สมุทรปราการ 10540',
        supported_equipment_types: ['EQ-001', 'EQ-003', 'EQ-004'],
        status: 'ACTIVE',
        created_at: hoursAgo(400),
      },
    ];

    this.serviceAreas = [
      { service_area_id: 'SA-000001', center_id: 'CTR-000001', province_code: '10', district_code: '1004', subdistrict_code: '100402', area_priority: 1, active: true },
      { service_area_id: 'SA-000002', center_id: 'CTR-000001', province_code: '10', district_code: '1004', area_priority: 2, active: true },
      { service_area_id: 'SA-000003', center_id: 'CTR-000001', province_code: '10', district_code: '1007', subdistrict_code: '100704', area_priority: 1, active: true },
      { service_area_id: 'SA-000004', center_id: 'CTR-000001', province_code: '10', district_code: '1007', area_priority: 2, active: true },
      { service_area_id: 'SA-000005', center_id: 'CTR-000001', province_code: '10', district_code: '1028', area_priority: 1, active: true },
      { service_area_id: 'SA-000006', center_id: 'CTR-000001', province_code: '10', district_code: '1039', area_priority: 2, active: true },
      { service_area_id: 'SA-000007', center_id: 'CTR-000002', province_code: '10', district_code: '1030', subdistrict_code: '103004', area_priority: 1, active: true },
      { service_area_id: 'SA-000008', center_id: 'CTR-000002', province_code: '10', district_code: '1030', area_priority: 2, active: true },
      { service_area_id: 'SA-000009', center_id: 'CTR-000002', province_code: '10', area_priority: 3, active: true },
      { service_area_id: 'SA-000010', center_id: 'CTR-000003', province_code: '12', district_code: '1206', area_priority: 1, active: true },
      { service_area_id: 'SA-000011', center_id: 'CTR-000003', province_code: '12', area_priority: 2, active: true },
      { service_area_id: 'SA-000012', center_id: 'CTR-000004', province_code: '11', area_priority: 1, active: true },
    ];

    this.technicians = [
      { technician_id: 'TEC-000001', center_id: 'CTR-000001', technician_name: 'สมชาย วัฒนกิจ', phone: '081-442-9011', max_active_jobs: 4, status: 'ACTIVE', service_quality_score: 94, quality_sample_count: 28 },
      { technician_id: 'TEC-000002', center_id: 'CTR-000001', technician_name: 'กิตติพงศ์ รัตนชัย', phone: '089-203-7741', max_active_jobs: 3, status: 'ACTIVE', service_quality_score: 89, quality_sample_count: 19 },
      { technician_id: 'TEC-000003', center_id: 'CTR-000001', technician_name: 'ณัฐธิดา ศรีสุวรรณ', phone: '086-711-5532', max_active_jobs: 3, status: 'ACTIVE', service_quality_score: 96, quality_sample_count: 22 },
      { technician_id: 'TEC-000004', center_id: 'CTR-000002', technician_name: 'ปวริศร์ ใจดี', phone: '082-519-4088', max_active_jobs: 4, status: 'ACTIVE', service_quality_score: 87, quality_sample_count: 14 },
      { technician_id: 'TEC-000005', center_id: 'CTR-000002', technician_name: 'ธนกร มงคลศิลป์', phone: '084-309-6120', max_active_jobs: 3, status: 'ACTIVE', service_quality_score: 82, quality_sample_count: 8 },
      { technician_id: 'TEC-000006', center_id: 'CTR-000003', technician_name: 'วรพล พันธ์งาม', phone: '085-990-1834', max_active_jobs: 3, status: 'ACTIVE', service_quality_score: 91, quality_sample_count: 16 },
      { technician_id: 'TEC-000007', center_id: 'CTR-000003', technician_name: 'ชลธิชา อรุณรุ่ง', phone: '091-228-4450', max_active_jobs: 2, status: 'ACTIVE', service_quality_score: 79, quality_sample_count: 2 }, // triggers Neutral score rule
      { technician_id: 'TEC-000008', center_id: 'CTR-000004', technician_name: 'อนุสรณ์ เกียรติสกุล', phone: '083-664-9201', max_active_jobs: 3, status: 'ACTIVE', service_quality_score: 92, quality_sample_count: 15 },
    ];

    const addSkill = (techId: string, code: string, level: number, certified: boolean, validUntil?: string) => {
      this.technicianSkills.push({
        technician_skill_id: this.nextId('TSK'),
        technician_id: techId,
        skill_code: code,
        skill_level: level,
        certified,
        valid_until: validUntil,
        active: true,
      });
    };

    // TEC-1: Laptop + OS + Printer expert
    addSkill('TEC-000001', 'SK-LAPTOP-HW', 5, true, '2028-06-30');
    addSkill('TEC-000001', 'SK-OS-WINMAC', 4, true, '2028-06-30');
    addSkill('TEC-000001', 'SK-PRINTER-HW', 3, false);

    // TEC-2: Laptop + Network + Firewall
    addSkill('TEC-000002', 'SK-LAPTOP-HW', 4, true, '2027-12-31');
    addSkill('TEC-000002', 'SK-NET-LAN', 5, true, '2028-03-31');
    addSkill('TEC-000002', 'SK-NET-FW', 4, true, '2028-03-31');

    // TEC-3: Server + Network + OS
    addSkill('TEC-000003', 'SK-SERVER-HW', 5, true, '2028-09-30');
    addSkill('TEC-000003', 'SK-NET-LAN', 4, true, '2028-09-30');
    addSkill('TEC-000003', 'SK-OS-WINMAC', 4, false);

    // TEC-4: Laptop + OS + Printer (BKK North)
    addSkill('TEC-000004', 'SK-LAPTOP-HW', 4, true, '2028-01-31');
    addSkill('TEC-000004', 'SK-OS-WINMAC', 3, true);
    addSkill('TEC-000004', 'SK-PRINTER-HW', 4, true);

    // TEC-5: Network + Printer (BKK North)
    addSkill('TEC-000005', 'SK-NET-LAN', 4, true, '2027-11-30');
    addSkill('TEC-000005', 'SK-LAPTOP-HW', 3, false);
    addSkill('TEC-000005', 'SK-PRINTER-HW', 3, false);

    // TEC-6: Laptop + Printer (Nonthaburi)
    addSkill('TEC-000006', 'SK-LAPTOP-HW', 4, true);
    addSkill('TEC-000006', 'SK-OS-WINMAC', 4, true);
    addSkill('TEC-000006', 'SK-PRINTER-HW', 4, true);

    // TEC-7: Laptop + OS (Nonthaburi, new tech with 2 samples -> neutral score)
    addSkill('TEC-000007', 'SK-LAPTOP-HW', 3, false);
    addSkill('TEC-000007', 'SK-OS-WINMAC', 3, false);

    // TEC-8: Server + Network + Laptop (East Hub)
    addSkill('TEC-000008', 'SK-SERVER-HW', 4, true, '2028-05-31');
    addSkill('TEC-000008', 'SK-NET-LAN', 4, true);
    addSkill('TEC-000008', 'SK-NET-FW', 3, true);
    addSkill('TEC-000008', 'SK-LAPTOP-HW', 4, true);

    // Seed schedules for today + next 3 days
    const slotDefs: { code: TimeSlotCode; start: string; end: string }[] = [
      { code: 'SLOT-AM', start: '09:00', end: '12:00' },
      { code: 'SLOT-PM', start: '13:00', end: '16:30' },
      { code: 'SLOT-EV', start: '17:00', end: '19:30' },
    ];
    for (const tech of this.technicians) {
      for (const date of [d0, d1, d2, d3]) {
        for (const s of slotDefs) {
          this.schedules.push({
            schedule_id: this.nextId('SCH'),
            technician_id: tech.technician_id,
            work_date: date,
            slot_code: s.code,
            slot_start: s.start,
            slot_end: s.end,
            capacity: s.code === 'SLOT-EV' ? 1 : 2,
            booked_count: 0,
            availability_status: 'AVAILABLE',
            updated_at: hoursAgo(10),
          });
        }
      }
    }

    // Rule Version 1.0.0
    this.ruleHistory = [
      {
        rule_version: '1.0.0',
        weights: {
          skill_fit: 35,
          area_fit: 25,
          schedule_fit: 20,
          workload_balance: 10,
          service_performance: 10,
        },
        min_match_score: 70,
        neutral_quality_score: 75,
        min_quality_samples: 3,
        response_timeout_minutes: 30,
        max_candidate_attempts: 3,
        max_technical_retries: 5,
        no_match_recheck_minutes: 30,
        effective_from: hoursAgo(720),
        updated_by: 'SYSTEM_INIT',
        change_note: 'ค่ามาตรฐานเริ่มต้นตามเอกสาร SRS-ITR-001 v0.9',
      },
    ];

    this.customers = [
      {
        customer_id: 'CUS-000001',
        customer_type: 'COMPANY',
        customer_name: 'บริษัท สยามดิจิทัล โซลูชันส์ จำกัด',
        company_name: 'บริษัท สยามดิจิทัล โซลูชันส์ จำกัด',
        contact_name: 'คุณอรพรรณ พงษ์ไพศาล',
        phone: '081-912-3456',
        email: 'oraphan@siamdigital.co.th',
        created_at: hoursAgo(120),
        status: 'ACTIVE',
      },
      {
        customer_id: 'CUS-000002',
        customer_type: 'COMPANY',
        customer_name: 'บริษัท เหนือเกล้า ลอจิสติกส์ จำกัด',
        company_name: 'บริษัท เหนือเกล้า ลอจิสติกส์ จำกัด',
        contact_name: 'คุณพีรพล ดำรงศักดิ์',
        phone: '089-456-7890',
        email: 'peerapon@nuerklao.co.th',
        created_at: hoursAgo(96),
        status: 'ACTIVE',
      },
      {
        customer_id: 'CUS-000003',
        customer_type: 'INDIVIDUAL',
        customer_name: 'คุณภาณุวัฒน์ สืบสาย',
        phone: '086-331-2099',
        email: 'phanuwat.s@example.co.th',
        created_at: hoursAgo(72),
        status: 'ACTIVE',
      },
      {
        customer_id: 'CUS-000004',
        customer_type: 'COMPANY',
        customer_name: 'โรงพยาบาลศรีนครินทร์อินเตอร์ (สาขาบางพลี)',
        company_name: 'โรงพยาบาลศรีนครินทร์อินเตอร์',
        contact_name: 'คุณนิรมล จิตต์แจ้ง',
        phone: '02-750-8812',
        email: 'it.helpdesk@sni-med.co.th',
        created_at: hoursAgo(48),
        status: 'ACTIVE',
      },
    ];

    // Seed representative jobs across statuses for KPI dashboard & testing
    const markSlotBooked = (techId: string, date: string, slotCode: TimeSlotCode) => {
      const slot = this.schedules.find(
        (sc) => sc.technician_id === techId && sc.work_date === date && sc.slot_code === slotCode,
      );
      if (slot) {
        slot.booked_count += 1;
        if (slot.booked_count >= slot.capacity) slot.availability_status = 'FULL';
      }
    };

    this.jobs = [
      {
        job_id: 'JOB-000001',
        idempotency_key: 'seed-job-001',
        customer_id: 'CUS-000001',
        equipment_type_id: 'EQ-001',
        brand: 'Lenovo',
        model: 'ThinkPad X1 Carbon Gen 11',
        serial_no: 'PF-4A92K1',
        symptom_code: 'BOOT_FAILURE',
        symptom_detail: 'เปิดเครื่องไม่ติด ไฟสถานะ Power กระพริบ 3 ครั้งแล้วดับ',
        required_skill_codes: ['SK-LAPTOP-HW'],
        province_code: '10',
        district_code: '1004',
        subdistrict_code: '100402',
        address_detail: 'ชั้น 18 อาคารยูไนเต็ดเซ็นเตอร์ ถ.สีลม',
        preferred_date: d0,
        preferred_time_slot: 'SLOT-AM',
        alternate_time_slots: ['SLOT-PM'],
        urgency: 'URGENT',
        job_status: 'ASSIGNED',
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_SUBDISTRICT', 'SCHEDULE_AVAILABLE', 'WORKLOAD_LOW', 'QUALITY_SCORE_HIGH'],
        active_assignment_id: 'ASN-000001',
        matched_rule_version: '1.0.0',
        created_at: minsAgo(22),
        updated_at: minsAgo(20),
      },
      {
        job_id: 'JOB-000002',
        idempotency_key: 'seed-job-002',
        customer_id: 'CUS-000001',
        equipment_type_id: 'EQ-003',
        brand: 'Cisco',
        model: 'Catalyst 9200L-24P',
        symptom_code: 'VPN_FIREWALL',
        symptom_detail: 'สาขาเชื่อมต่อ Site-to-Site VPN ไม่ได้หลังรีสตาร์ทระบบ',
        required_skill_codes: ['SK-NET-LAN', 'SK-NET-FW'],
        province_code: '10',
        district_code: '1007',
        subdistrict_code: '100704',
        address_detail: 'ชั้น 9 อาคารออลซีซั่นส์เพลส ถ.วิทยุ',
        preferred_date: d0,
        preferred_time_slot: 'SLOT-PM',
        alternate_time_slots: ['SLOT-EV'],
        urgency: 'CRITICAL',
        job_status: 'IN_PROGRESS',
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_SUBDISTRICT', 'SCHEDULE_AVAILABLE', 'QUALITY_SCORE_HIGH'],
        active_assignment_id: 'ASN-000002',
        matched_rule_version: '1.0.0',
        created_at: hoursAgo(3),
        updated_at: minsAgo(35),
      },
      {
        job_id: 'JOB-000003',
        idempotency_key: 'seed-job-003',
        customer_id: 'CUS-000002',
        equipment_type_id: 'EQ-002',
        brand: 'HP',
        model: 'LaserJet Enterprise M611',
        symptom_code: 'PAPER_JAM',
        symptom_detail: 'กระดาษติดถาด 2 ทุกครั้งที่พิมพ์เกิน 5 หน้า',
        required_skill_codes: ['SK-PRINTER-HW'],
        province_code: '10',
        district_code: '1030',
        subdistrict_code: '103004',
        address_detail: 'อาคารซันทาวเวอร์ส B ชั้น 12 ถ.วิภาวดีรังสิต',
        preferred_date: d0,
        preferred_time_slot: 'SLOT-AM',
        alternate_time_slots: ['SLOT-PM'],
        urgency: 'NORMAL',
        job_status: 'ACCEPTED',
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_SUBDISTRICT', 'SCHEDULE_AVAILABLE', 'WORKLOAD_LOW'],
        active_assignment_id: 'ASN-000003',
        matched_rule_version: '1.0.0',
        created_at: hoursAgo(4),
        updated_at: hoursAgo(2),
      },
      {
        job_id: 'JOB-000004',
        idempotency_key: 'seed-job-004',
        customer_id: 'CUS-000004',
        equipment_type_id: 'EQ-004',
        brand: 'Dell',
        model: 'PowerEdge R750',
        symptom_code: 'RAID_DEGRADED',
        symptom_detail: 'Drive Bay 3 แจ้ง Predictive Failure ใน iDRAC',
        required_skill_codes: ['SK-SERVER-HW'],
        province_code: '11',
        district_code: '1103',
        subdistrict_code: '110302',
        address_detail: 'ห้อง Server อาคาร B ชั้น 2 ถ.บางนา-ตราด กม.12',
        preferred_date: d0,
        preferred_time_slot: 'SLOT-PM',
        alternate_time_slots: [],
        urgency: 'CRITICAL',
        job_status: 'COMPLETED',
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_PROVINCE', 'SCHEDULE_AVAILABLE', 'QUALITY_SCORE_HIGH'],
        active_assignment_id: 'ASN-000004',
        matched_rule_version: '1.0.0',
        resolution_note: 'เปลี่ยนฮาร์ดดิสก์ Hot-Spare 2.4TB SAS และ rebuild RAID-5 สมบูรณ์ 100%',
        created_at: hoursAgo(28),
        updated_at: hoursAgo(18),
      },
      {
        job_id: 'JOB-000005',
        idempotency_key: 'seed-job-005',
        customer_id: 'CUS-000003',
        equipment_type_id: 'EQ-001',
        brand: 'Dell',
        model: 'Latitude 5440',
        symptom_code: 'DISPLAY_FAULT',
        symptom_detail: 'หน้าจอกระพริบเป็นเส้นแนวนอนเมื่อเปิดมุมเกิน 90 องศา',
        required_skill_codes: ['SK-LAPTOP-HW'],
        province_code: '12',
        district_code: '1206',
        subdistrict_code: '120606',
        address_detail: 'หมู่บ้านเมืองทองธานี ซ.แจ้งวัฒนะ-ปากเกร็ด 33',
        preferred_date: d1,
        preferred_time_slot: 'SLOT-AM',
        alternate_time_slots: ['SLOT-PM'],
        urgency: 'NORMAL',
        job_status: 'COMPLETED',
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_DISTRICT', 'SCHEDULE_AVAILABLE', 'QUALITY_SCORE_HIGH'],
        active_assignment_id: 'ASN-000005',
        matched_rule_version: '1.0.0',
        resolution_note: 'เปลี่ยนสายแพรจอ eDP และทดสอบการพับหน้าจอ 30 รอบผ่านปกติ',
        created_at: hoursAgo(50),
        updated_at: hoursAgo(40),
      },
      {
        job_id: 'JOB-000006',
        idempotency_key: 'seed-job-006',
        customer_id: 'CUS-000002',
        equipment_type_id: 'EQ-004',
        brand: 'HPE',
        model: 'ProLiant DL380',
        symptom_code: 'UPS_FAILURE',
        symptom_detail: 'UPS มีเสียงร้องเตือนต่อเนื่องและไม่สลับจ่ายไฟเมื่อทดสอบ',
        required_skill_codes: ['SK-SERVER-HW'],
        province_code: '50',
        district_code: '5001',
        subdistrict_code: '500101',
        address_detail: 'สาขาเชียงใหม่ ถ.ห้วยแก้ว ต.ศรีภูมิ',
        preferred_date: d1,
        preferred_time_slot: 'SLOT-AM',
        alternate_time_slots: ['SLOT-PM'],
        urgency: 'URGENT',
        job_status: 'NO_MATCH_AVAILABLE',
        reason_codes: ['OUT_OF_AREA'],
        matched_rule_version: '1.0.0',
        created_at: hoursAgo(6),
        updated_at: hoursAgo(6),
      },
      {
        job_id: 'JOB-000007',
        idempotency_key: 'seed-job-007',
        customer_id: 'CUS-000003',
        equipment_type_id: 'EQ-001',
        brand: 'HP',
        model: 'EliteBook 840',
        symptom_code: 'LAPTOP_OTHER',
        symptom_detail: 'เครื่องช้ามาก',
        required_skill_codes: [],
        province_code: '10',
        district_code: '1039',
        subdistrict_code: '103901',
        address_detail: 'ซ.สุขุมวิท 21 (อโศก)',
        preferred_date: d2,
        preferred_time_slot: 'SLOT-PM',
        alternate_time_slots: [],
        urgency: 'NORMAL',
        job_status: 'NEED_CUSTOMER_INFO',
        validation_errors: ['SYMPTOM_AMBIGUOUS'],
        reason_codes: ['SYMPTOM_AMBIGUOUS'],
        created_at: hoursAgo(5),
        updated_at: hoursAgo(5),
      },
    ];

    this.assignments = [
      {
        assignment_id: 'ASN-000001',
        job_id: 'JOB-000001',
        center_id: 'CTR-000001',
        technician_id: 'TEC-000001',
        match_score: 96.4,
        skill_score: 96,
        area_score: 100,
        schedule_score: 100,
        workload_score: 100,
        service_performance_score: 94,
        area_specificity: 'SUBDISTRICT',
        booked_slot_code: 'SLOT-AM',
        booked_date: d0,
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_SUBDISTRICT', 'SCHEDULE_AVAILABLE', 'WORKLOAD_LOW', 'QUALITY_SCORE_HIGH'],
        rule_version: '1.0.0',
        assignment_status: 'ASSIGNED',
        idempotency_key: 'asn-seed-001',
        assigned_at: minsAgo(20),
        response_due_at: minsFromNow(10),
        retry_count: 0,
      },
      {
        assignment_id: 'ASN-000002',
        job_id: 'JOB-000002',
        center_id: 'CTR-000001',
        technician_id: 'TEC-000002',
        match_score: 94.1,
        skill_score: 92,
        area_score: 100,
        schedule_score: 100,
        workload_score: 100,
        service_performance_score: 89,
        area_specificity: 'SUBDISTRICT',
        booked_slot_code: 'SLOT-PM',
        booked_date: d0,
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_SUBDISTRICT', 'SCHEDULE_AVAILABLE', 'QUALITY_SCORE_HIGH'],
        rule_version: '1.0.0',
        assignment_status: 'ACCEPTED',
        idempotency_key: 'asn-seed-002',
        assigned_at: hoursAgo(3),
        accepted_at: hoursAgo(2.7),
        retry_count: 0,
      },
      {
        assignment_id: 'ASN-000003',
        job_id: 'JOB-000003',
        center_id: 'CTR-000002',
        technician_id: 'TEC-000004',
        match_score: 93.9,
        skill_score: 100,
        area_score: 100,
        schedule_score: 100,
        workload_score: 100,
        service_performance_score: 87,
        area_specificity: 'SUBDISTRICT',
        booked_slot_code: 'SLOT-AM',
        booked_date: d0,
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_SUBDISTRICT', 'SCHEDULE_AVAILABLE', 'WORKLOAD_LOW'],
        rule_version: '1.0.0',
        assignment_status: 'ACCEPTED',
        idempotency_key: 'asn-seed-003',
        assigned_at: hoursAgo(4),
        accepted_at: hoursAgo(3.5),
        retry_count: 0,
      },
      {
        assignment_id: 'ASN-000004',
        job_id: 'JOB-000004',
        center_id: 'CTR-000004',
        technician_id: 'TEC-000008',
        match_score: 81.2,
        skill_score: 84,
        area_score: 60,
        schedule_score: 100,
        workload_score: 100,
        service_performance_score: 92,
        area_specificity: 'PROVINCE',
        booked_slot_code: 'SLOT-PM',
        booked_date: d0,
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_PROVINCE', 'SCHEDULE_AVAILABLE', 'QUALITY_SCORE_HIGH'],
        rule_version: '1.0.0',
        assignment_status: 'COMPLETED',
        idempotency_key: 'asn-seed-004',
        assigned_at: hoursAgo(28),
        accepted_at: hoursAgo(27.5),
        completed_at: hoursAgo(18),
        retry_count: 0,
      },
      {
        assignment_id: 'ASN-000005',
        job_id: 'JOB-000005',
        center_id: 'CTR-000003',
        technician_id: 'TEC-000006',
        match_score: 91.6,
        skill_score: 100,
        area_score: 82,
        schedule_score: 100,
        workload_score: 100,
        service_performance_score: 91,
        area_specificity: 'DISTRICT',
        booked_slot_code: 'SLOT-AM',
        booked_date: d1,
        reason_codes: ['SKILL_MATCH', 'AREA_MATCH_DISTRICT', 'SCHEDULE_AVAILABLE', 'QUALITY_SCORE_HIGH'],
        rule_version: '1.0.0',
        assignment_status: 'COMPLETED',
        idempotency_key: 'asn-seed-005',
        assigned_at: hoursAgo(50),
        accepted_at: hoursAgo(49),
        completed_at: hoursAgo(40),
        retry_count: 0,
      },
    ];

    markSlotBooked('TEC-000001', d0, 'SLOT-AM');
    markSlotBooked('TEC-000002', d0, 'SLOT-PM');
    markSlotBooked('TEC-000004', d0, 'SLOT-AM');

    this.addLog({
      event_type: 'JOB_ASSIGNED',
      entity_type: 'Repair_Job',
      entity_id: 'JOB-000001',
      actor_type: 'SYSTEM',
      actor_id: 'MATCHING_WORKER',
      result: 'SUCCESS',
      reason_code: 'AREA_MATCH_SUBDISTRICT',
      detail: { assignment_id: 'ASN-000001', tech_id: 'TEC-000001', score: 96.4, rule_version: '1.0.0' },
    });
    this.addLog({
      event_type: 'MATCH_NO_RESULT',
      entity_type: 'Repair_Job',
      entity_id: 'JOB-000006',
      actor_type: 'SYSTEM',
      actor_id: 'MATCHING_WORKER',
      result: 'FAILED',
      reason_code: 'OUT_OF_AREA',
      detail: { province_code: '50', rule_version: '1.0.0' },
    });
    this.addLog({
      event_type: 'VALIDATION_FAILED',
      entity_type: 'Repair_Job',
      entity_id: 'JOB-000007',
      actor_type: 'SYSTEM',
      actor_id: 'VALIDATOR',
      result: 'FAILED',
      reason_code: 'SYMPTOM_AMBIGUOUS',
      detail: { field: 'symptom_detail' },
    });
    this.addLog({
      event_type: 'JOB_STATUS_CHANGED',
      entity_type: 'Repair_Job',
      entity_id: 'JOB-000002',
      actor_type: 'TECHNICIAN',
      actor_id: 'TEC-000002',
      result: 'SUCCESS',
      detail: { from: 'ACCEPTED', to: 'IN_PROGRESS' },
    });
    this.addNotification({
      job_id: 'JOB-000001',
      recipient_type: 'TECHNICIAN',
      recipient_id: 'TEC-000001',
      channel: 'IN_APP',
      template_code: 'JOB_ASSIGNED_ALERT',
      summary: 'มอบหมายงาน JOB-000001 (ThinkPad X1 เปิดไม่ติด) กรุณาตอบรับภายใน 30 นาที',
    });
    this.addNotification({
      job_id: 'JOB-000006',
      recipient_type: 'CUSTOMER',
      recipient_id: 'CUS-000002',
      channel: 'IN_APP',
      template_code: 'NO_MATCH_NOTICE',
      summary: 'ยังไม่พบศูนย์บริการในพื้นที่เชียงใหม่ ระบบจะตรวจสอบซ้ำอัตโนมัติเมื่อเปิดพื้นที่เพิ่ม',
    });
  }
}

export const store = new RepairPlatformStore();
