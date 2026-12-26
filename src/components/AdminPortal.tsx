import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Download, RefreshCw, Search } from 'lucide-react';
import {
  JOB_STATUS_LABEL,
  REASON_CODE_LABEL,
  THAI_AREAS,
  TIME_SLOT_META,
} from '../shared/srs';
import type {
  EquipmentTypeRecord,
  JobStatus,
  MatchEvaluationResult,
  MatchingRuleConfig,
  NotificationLogRecord,
  ServiceCenterRecord,
  SkillCatalogRecord,
  SymptomCatalogRecord,
  SystemLogRecord,
  TimeSlotCode,
} from '../shared/srs';
import { apiRequest, downloadAuthorizedFile } from '../lib/api';
import {
  formatThaiDate,
  formatThaiDateTime,
  JobStatusText,
  ReasonSummary,
  ScoreBar,
  UrgencyText,
} from './ui/StatusText';

type AdminSection = 'overview' | 'jobs' | 'master' | 'rules' | 'logs';

interface DashboardResponse {
  kpi: {
    total_jobs: number;
    active_jobs: number;
    completed_jobs: number;
    exceptions_count: number;
    auto_match_rate: number;
    first_time_success_rate: number;
    manual_matching_rate: number;
    duplicate_assignments: number;
    avg_match_score: number;
  };
  status_distribution: { status: JobStatus; count: number }[];
  province_distribution: { province: string; count: number }[];
  center_stats: {
    center_id: string;
    center_name: string;
    status: string;
    tech_count: number;
    active_jobs: number;
    capacity: number;
    assigned_total: number;
  }[];
  active_rule_version: string;
  data_store: {
    mode: string;
    configured: boolean;
    spreadsheetIdSet: boolean;
    serviceAccountSet: boolean;
    worksheets: string[];
  };
}

interface AdminJobRow {
  job_id: string;
  job_status: JobStatus;
  urgency: 'NORMAL' | 'URGENT' | 'CRITICAL';
  customer_name: string;
  equipment_type_name: string;
  symptom_label: string;
  symptom_detail: string;
  area_name: string;
  preferred_date: string;
  preferred_time_slot: TimeSlotCode;
  reason_codes?: string[];
  matched_rule_version?: string;
  created_at: string;
  active_assignment: {
    assignment_id: string;
    technician_name: string;
    center_name: string;
    match_score: number;
    skill_score: number;
    area_score: number;
    schedule_score: number;
    workload_score: number;
    service_performance_score: number;
    rule_version: string;
    reason_codes: string[];
  } | null;
  assignment_history: {
    assignment_id: string;
    technician_name: string;
    center_name: string;
    assignment_status: string;
    match_score: number;
    decline_reason_code?: string;
    retry_count: number;
    assigned_at: string;
  }[];
}

interface AdminMasterResponse {
  centers: ServiceCenterRecord[];
  technicians: {
    technician_id: string;
    center_id: string;
    center_name: string;
    technician_name: string;
    phone: string;
    max_active_jobs: number;
    active_jobs: number;
    status: string;
    service_quality_score: number;
    quality_sample_count: number;
    skills: { skill_code: string; skill_level: number; certified: boolean }[];
  }[];
  serviceAreas: {
    service_area_id: string;
    center_id: string;
    center_name: string;
    province_code: string;
    district_code?: string;
    subdistrict_code?: string;
    area_name: string;
    area_priority: number;
    active: boolean;
  }[];
  equipmentTypes: EquipmentTypeRecord[];
  symptoms: SymptomCatalogRecord[];
  skills: SkillCatalogRecord[];
  activeRules: MatchingRuleConfig;
  ruleHistory: MatchingRuleConfig[];
}

export function AdminPortal({ initialSection = 'overview' }: { initialSection?: AdminSection }) {
  const [section, setSection] = useState<AdminSection>(initialSection);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);
  const [jobs, setJobs] = useState<AdminJobRow[]>([]);
  const [master, setMaster] = useState<AdminMasterResponse | null>(null);
  const [systemLogs, setSystemLogs] = useState<SystemLogRecord[]>([]);
  const [notificationLogs, setNotificationLogs] = useState<NotificationLogRecord[]>([]);

  // Jobs filters
  const [jobSearch, setJobSearch] = useState('');
  const [jobMode, setJobMode] = useState<'all' | 'exceptions'>('all');
  const [jobStatusFilter, setJobStatusFilter] = useState('ALL');
  const [selectedJob, setSelectedJob] = useState<AdminJobRow | null>(null);

  // Master sub-tab & forms
  const [masterTab, setMasterTab] = useState<'centers' | 'techs' | 'areas'>('areas');
  const [newAreaCenter, setNewAreaCenter] = useState('CTR-000001');
  const [newAreaProv, setNewAreaProv] = useState('50');
  const [newAreaDist, setNewAreaDist] = useState('');
  const [newTechName, setNewTechName] = useState('');
  const [newTechPhone, setNewTechPhone] = useState('');
  const [newTechCenter, setNewTechCenter] = useState('CTR-000001');
  const [newTechSkills, setNewTechSkills] = useState<string[]>(['SK-LAPTOP-HW']);

  // Rule Editor state
  const [wSkill, setWSkill] = useState(35);
  const [wArea, setWArea] = useState(25);
  const [wSchedule, setWSchedule] = useState(20);
  const [wWorkload, setWWorkload] = useState(10);
  const [wPerf, setWPerf] = useState(10);
  const [minScore, setMinScore] = useState(70);
  const [timeoutMin, setTimeoutMin] = useState(30);
  const [maxAttempts, setMaxAttempts] = useState(3);
  const [changeNote, setChangeNote] = useState('');

  // Simulator state
  const [simEq, setSimEq] = useState('EQ-001');
  const [simSym, setSimSym] = useState('BOOT_FAILURE');
  const [simProv, setSimProv] = useState('10');
  const [simDist, setSimDist] = useState('1004');
  const [simSub, setSimSub] = useState('100402');
  const [simDate, setSimDate] = useState(new Date().toISOString().slice(0, 10));
  const [simSlot, setSimSlot] = useState<TimeSlotCode>('SLOT-AM');
  const [simResult, setSimResult] = useState<{
    required_skill_codes: string[];
    evaluation: MatchEvaluationResult;
  } | null>(null);

  // Logs filter
  const [logSearch, setLogSearch] = useState('');
  const [logEventFilter, setLogEventFilter] = useState('ALL');

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  const loadAll = useCallback(async () => {
    try {
      const [dash, jobRes, mast, logRes] = await Promise.all([
        apiRequest<DashboardResponse>('/api/v1/admin/dashboard'),
        apiRequest<{ items: AdminJobRow[] }>('/api/v1/jobs?limit=50'),
        apiRequest<AdminMasterResponse>('/api/v1/admin/master'),
        apiRequest<{ systemLogs: SystemLogRecord[]; notificationLogs: NotificationLogRecord[] }>('/api/v1/admin/logs'),
      ]);
      setDashboard(dash);
      setJobs(jobRes.items);
      setMaster(mast);
      setSystemLogs(logRes.systemLogs);
      setNotificationLogs(logRes.notificationLogs);
      const r = mast.activeRules;
      setWSkill(r.weights.skill_fit);
      setWArea(r.weights.area_fit);
      setWSchedule(r.weights.schedule_fit);
      setWWorkload(r.weights.workload_balance);
      setWPerf(r.weights.service_performance);
      setMinScore(r.min_match_score);
      setTimeoutMin(r.response_timeout_minutes);
      setMaxAttempts(r.max_candidate_attempts);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const filteredJobs = useMemo(() => {
    const q = jobSearch.trim().toLowerCase();
    return jobs.filter((j) => {
      if (
        jobMode === 'exceptions' &&
        !['NO_MATCH_AVAILABLE', 'WAITING_FOR_AVAILABILITY', 'AUTO_RETRY', 'NEED_CUSTOMER_INFO'].includes(j.job_status)
      ) {
        return false;
      }
      if (jobStatusFilter !== 'ALL' && j.job_status !== jobStatusFilter) return false;
      if (q) {
        return (
          j.job_id.toLowerCase().includes(q) ||
          j.customer_name.toLowerCase().includes(q) ||
          j.area_name.toLowerCase().includes(q) ||
          j.symptom_label.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [jobs, jobSearch, jobMode, jobStatusFilter]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return systemLogs.filter((l) => {
      if (logEventFilter !== 'ALL' && l.event_type !== logEventFilter) return false;
      if (q) {
        return (
          l.entity_id.toLowerCase().includes(q) ||
          l.event_type.toLowerCase().includes(q) ||
          l.correlation_id.toLowerCase().includes(q) ||
          (l.reason_code ?? '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [systemLogs, logSearch, logEventFilter]);

  const weightTotal = wSkill + wArea + wSchedule + wWorkload + wPerf;

  async function handleRecheckExceptions() {
    setBanner(null);
    try {
      const res = await apiRequest<{ checked: number; matched: number }>('/api/v1/admin/exceptions/recheck', {
        method: 'POST',
      });
      setBanner({
        type: 'ok',
        text: `ตรวจสอบซ้ำด้วยกฎอัตโนมัติ ${res.checked} รายการ — จับคู่ช่างได้ใหม่ ${res.matched} รายการ`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }

  async function handleAddArea(e: FormEvent) {
    e.preventDefault();
    setBanner(null);
    try {
      const res = await apiRequest<{ area: { area_name: string }; recheck: { matched: number } }>(
        '/api/v1/admin/service-areas',
        {
          method: 'POST',
          body: JSON.stringify({
            center_id: newAreaCenter,
            province_code: newAreaProv,
            district_code: newAreaDist || undefined,
            area_priority: 1,
            active: true,
          }),
        },
      );
      setBanner({
        type: 'ok',
        text: `เพิ่มพื้นที่ ${res.area.area_name} แล้ว${
          res.recheck.matched > 0 ? ` — ระบบจับคู่งานค้างได้อัตโนมัติ ${res.recheck.matched} งาน` : ''
        }`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }

  async function handleToggleArea(areaId: string, active: boolean) {
    try {
      await apiRequest(`/api/v1/admin/service-areas/${areaId}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: !active }),
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }

  async function handleToggleCenter(centerId: string, current: string) {
    const next = current === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
    try {
      await apiRequest(`/api/v1/admin/centers/${centerId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next }),
      });
      setBanner({ type: 'ok', text: `ปรับสถานะศูนย์บริการ ${centerId} เป็น ${next} แล้ว` });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }

  async function handleAddTechnician(e: FormEvent) {
    e.preventDefault();
    try {
      const res = await apiRequest<{ recheck: { matched: number } }>('/api/v1/admin/technicians', {
        method: 'POST',
        body: JSON.stringify({
          center_id: newTechCenter,
          technician_name: newTechName,
          phone: newTechPhone,
          max_active_jobs: 3,
          status: 'ACTIVE',
          skill_codes: newTechSkills,
        }),
      });
      setNewTechName('');
      setNewTechPhone('');
      setBanner({
        type: 'ok',
        text: `เพิ่มข้อมูลช่างเรียบร้อยแล้ว${
          res.recheck.matched > 0 ? ` — จับคู่งานค้างอัตโนมัติ ${res.recheck.matched} งาน` : ''
        }`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }

  async function handleToggleTech(techId: string, current: string) {
    const next = current === 'ACTIVE' ? 'ON_LEAVE' : 'ACTIVE';
    try {
      await apiRequest(`/api/v1/admin/technicians/${techId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next }),
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }

  async function handleSaveRuleVersion(e: FormEvent) {
    e.preventDefault();
    setBanner(null);
    try {
      const res = await apiRequest<{ activeRules: MatchingRuleConfig; recheck: { matched: number } }>(
        '/api/v1/admin/matching-rules',
        {
          method: 'PATCH',
          body: JSON.stringify({
            weights: {
              skill_fit: Number(wSkill),
              area_fit: Number(wArea),
              schedule_fit: Number(wSchedule),
              workload_balance: Number(wWorkload),
              service_performance: Number(wPerf),
            },
            min_match_score: Number(minScore),
            response_timeout_minutes: Number(timeoutMin),
            max_candidate_attempts: Number(maxAttempts),
            change_note: changeNote,
          }),
        },
      );
      setChangeNote('');
      setBanner({
        type: 'ok',
        text: `บันทึกกฎเวอร์ชันใหม่ v${res.activeRules.rule_version} แล้ว${
          res.recheck.matched > 0 ? ` — จับคู่งานค้างอัตโนมัติ ${res.recheck.matched} งาน` : ''
        }`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }

  async function handleSimulate(e: FormEvent) {
    e.preventDefault();
    try {
      const res = await apiRequest<{
        required_skill_codes: string[];
        evaluation: MatchEvaluationResult;
      }>('/api/v1/admin/matching/simulate', {
        method: 'POST',
        body: JSON.stringify({
          equipmentTypeId: simEq,
          symptomCode: simSym,
          provinceCode: simProv,
          districtCode: simDist,
          subdistrictCode: simSub || undefined,
          preferredDate: simDate,
          preferredTimeSlot: simSlot,
          alternateTimeSlots: [],
        }),
      });
      setSimResult(res);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }

  const navItems: { id: AdminSection; label: string }[] = [
    { id: 'overview', label: 'ภาพรวม KPI' },
    { id: 'jobs', label: 'ใบงานและข้อยกเว้น' },
    { id: 'master', label: 'ข้อมูลหลักและพื้นที่' },
    { id: 'rules', label: 'กฎจับคู่และตัวจำลอง' },
    { id: 'logs', label: 'บันทึกเหตุการณ์' },
  ];

  const simProvObj = THAI_AREAS.find((p) => p.code === simProv);
  const simDistObj = simProvObj?.districts.find((d) => d.code === simDist);
  const simSymptoms = (master?.symptoms ?? []).filter((s) => s.equipment_type_id === simEq);
  const areaProvObj = THAI_AREAS.find((p) => p.code === newAreaProv);

  return (
    <div className="space-y-6">
      {/* Sub-navigation bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E6ED] pb-4">
        <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-[#F1F4F8]">
          {navItems.map((n) => (
            <button
              key={n.id}
              type="button"
              onClick={() => setSection(n.id)}
              className={`px-3.5 py-1.5 text-[13px] font-medium whitespace-nowrap transition-colors ${
                section === n.id
                  ? 'bg-white text-[#0F172A] border border-[#E2E6ED]'
                  : 'text-[#475569] hover:text-[#0F172A]'
              }`}
            >
              {n.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => downloadAuthorizedFile('/api/v1/admin/export?format=csv', 'repair-jobs-backup.csv')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-[#CBD5E1] bg-white hover:bg-[#F7F8FA] text-[13px] text-[#334155] whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>ส่งออก CSV</span>
          </button>
          <button
            type="button"
            onClick={loadAll}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-[#CBD5E1] bg-white hover:bg-[#F7F8FA] text-[13px] text-[#334155] whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>รีเฟรช</span>
          </button>
        </div>
      </div>

      {banner && (
        <div
          className={`p-3.5 border text-[13px] ${
            banner.type === 'ok'
              ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#166534]'
              : 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
          }`}
        >
          {banner.text}
        </div>
      )}

      {/* SECTION 1: KPI OVERVIEW */}
      {section === 'overview' && dashboard && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white border border-[#E2E6ED] p-5">
              <p className="text-[12px] text-[#64748B]">Auto-Match Rate (เป้า ≥ 99%)</p>
              <p className="text-[28px] font-mono font-semibold text-[#0F3557] mt-1 tabular-nums">
                {dashboard.kpi.auto_match_rate}%
              </p>
              <p className="text-[12px] text-[#475569] mt-1">
                เฉลี่ยคะแนน {dashboard.kpi.avg_match_score}/100
              </p>
            </div>
            <div className="bg-white border border-[#E2E6ED] p-5">
              <p className="text-[12px] text-[#64748B]">First-time Success (เป้า ≥ 95%)</p>
              <p className="text-[28px] font-mono font-semibold text-[#127475] mt-1 tabular-nums">
                {dashboard.kpi.first_time_success_rate}%
              </p>
              <p className="text-[12px] text-[#475569] mt-1">
                มอบหมายสำเร็จรอบแรก
              </p>
            </div>
            <div className="bg-white border border-[#E2E6ED] p-5">
              <p className="text-[12px] text-[#64748B]">ใบงานทั้งหมด / กำลังดำเนินการ</p>
              <p className="text-[28px] font-mono font-semibold text-[#0F172A] mt-1 tabular-nums">
                {dashboard.kpi.total_jobs}
                <span className="text-[18px] text-[#64748B] font-normal"> / {dashboard.kpi.active_jobs}</span>
              </p>
              <p className="text-[12px] text-[#475569] mt-1">
                ปิดงานแล้ว {dashboard.kpi.completed_jobs} · ข้อยกเว้น {dashboard.kpi.exceptions_count}
              </p>
            </div>
            <div className="bg-white border border-[#E2E6ED] p-5">
              <p className="text-[12px] text-[#64748B]">Manual Matching / งานซ้ำ</p>
              <p className="text-[28px] font-mono font-semibold text-[#0F172A] mt-1 tabular-nums">
                {dashboard.kpi.manual_matching_rate}%
                <span className="text-[18px] text-[#64748B] font-normal"> / {dashboard.kpi.duplicate_assignments}</span>
              </p>
              <p className="text-[12px] text-[#127475] mt-1">
                ไม่มี Human-in-the-loop (เป้า 0)
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 bg-white border border-[#E2E6ED] p-6">
              <div className="mb-4">
                <h2 className="text-[16px] font-semibold text-[#0F172A]">ปริมาณงานแยกตามสถานะ</h2>
                <p className="text-[12px] text-[#64748B] mt-0.5">
                  ข้อมูลสดจากระบบ (Rule Version v{dashboard.active_rule_version})
                </p>
              </div>
              <div className="h-[260px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={dashboard.status_distribution.map((d) => ({
                      label: JOB_STATUS_LABEL[d.status] ?? d.status,
                      count: d.count,
                    }))}
                    layout="vertical"
                    margin={{ top: 0, right: 20, left: 10, bottom: 0 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E6ED" horizontal={false} />
                    <XAxis type="number" allowDecimals={false} tick={{ fontSize: 12, fill: '#64748B' }} />
                    <YAxis
                      type="category"
                      dataKey="label"
                      width={150}
                      tick={{ fontSize: 12, fill: '#334155' }}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#FFFFFF',
                        borderColor: '#E2E6ED',
                        fontSize: 12,
                      }}
                    />
                    <Bar dataKey="count" name="จำนวนใบงาน" fill="#0F3557" barSize={18} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="lg:col-span-5 bg-white border border-[#E2E6ED] p-6 space-y-5">
              <div>
                <h2 className="text-[16px] font-semibold text-[#0F172A]">ภาระงานศูนย์บริการ</h2>
                <p className="text-[12px] text-[#64748B] mt-0.5">งานคงค้างเทียบความจุสูงสุดของช่างในสังกัด</p>
              </div>
              <div className="space-y-4">
                {dashboard.center_stats.map((c) => {
                  const pct = c.capacity > 0 ? Math.round((c.active_jobs / c.capacity) * 100) : 0;
                  return (
                    <div key={c.center_id} className="space-y-1.5">
                      <div className="flex items-center justify-between text-[13px]">
                        <span className="text-[#0F172A] font-medium truncate pr-2">{c.center_name}</span>
                        <span className="font-mono text-[#475569] tabular-nums whitespace-nowrap">
                          {c.active_jobs}/{c.capacity} งาน
                        </span>
                      </div>
                      <div className="h-2 bg-[#E2E6ED] overflow-hidden">
                        <div className="h-full bg-[#127475]" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="pt-4 border-t border-[#E2E6ED] space-y-2 text-[13px]">
                <div className="flex items-center justify-between">
                  <span className="text-[#64748B]">Data Store Adapter</span>
                  <span className="font-mono text-[#0F172A]">{dashboard.data_store.mode}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#64748B]">Google Sheets API</span>
                  <span className={dashboard.data_store.configured ? 'text-[#127475]' : 'text-[#64748B]'}>
                    {dashboard.data_store.configured ? 'กำหนดค่าแล้ว' : 'รอเชื่อมต่อผ่าน Env'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#64748B]">Schema Worksheets</span>
                  <span className="font-mono text-[#0F172A] tabular-nums">
                    {dashboard.data_store.worksheets.length} ตาราง
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SECTION 2: ALL JOBS & EXCEPTIONS (NO manual technician override button!) */}
      {section === 'jobs' && (
        <div className="bg-white border border-[#E2E6ED]">
          <div className="p-5 border-b border-[#E2E6ED] flex flex-wrap items-center justify-between gap-4">
            <div className="inline-flex items-center gap-1 p-1 bg-[#F1F4F8]">
              <button
                type="button"
                onClick={() => setJobMode('all')}
                className={`px-3.5 py-1.5 text-[13px] font-medium whitespace-nowrap ${
                  jobMode === 'all' ? 'bg-white text-[#0F172A] border border-[#E2E6ED]' : 'text-[#475569]'
                }`}
              >
                งานทั้งหมด ({jobs.length})
              </button>
              <button
                type="button"
                onClick={() => setJobMode('exceptions')}
                className={`px-3.5 py-1.5 text-[13px] font-medium whitespace-nowrap ${
                  jobMode === 'exceptions' ? 'bg-white text-[#0F172A] border border-[#E2E6ED]' : 'text-[#475569]'
                }`}
              >
                ข้อยกเว้น / รอจับคู่ (
                {
                  jobs.filter((j) =>
                    ['NO_MATCH_AVAILABLE', 'WAITING_FOR_AVAILABILITY', 'AUTO_RETRY', 'NEED_CUSTOMER_INFO'].includes(
                      j.job_status,
                    ),
                  ).length
                }
                )
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-4 h-4 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={jobSearch}
                  onChange={(e) => setJobSearch(e.target.value)}
                  placeholder="ค้นหา Job ID / ลูกค้า / พื้นที่"
                  className="pl-9 pr-3 py-2 text-[13px] border border-[#CBD5E1] outline-none focus:border-[#0F3557]"
                />
              </div>
              <select
                value={jobStatusFilter}
                onChange={(e) => setJobStatusFilter(e.target.value)}
                className="px-3 py-2 text-[13px] border border-[#CBD5E1] outline-none bg-white"
              >
                <option value="ALL">ทุกสถานะ</option>
                {Object.entries(JOB_STATUS_LABEL).map(([code, label]) => (
                  <option key={code} value={code}>{label}</option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleRecheckExceptions}
                className="px-4 py-2 bg-[#0F3557] hover:bg-[#0A2540] text-white text-[13px] font-medium whitespace-nowrap"
              >
                ตรวจสอบจับคู่อัตโนมัติซ้ำ
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-[13px]">
              <thead>
                <tr className="border-b border-[#E2E6ED] text-[12px] font-medium text-[#64748B]">
                  <th className="py-3 px-5">รหัสงาน</th>
                  <th className="py-3 px-4">ลูกค้า / อุปกรณ์</th>
                  <th className="py-3 px-4">พื้นที่</th>
                  <th className="py-3 px-4">ผู้รับมอบหมาย</th>
                  <th className="py-3 px-4 text-right">คะแนน</th>
                  <th className="py-3 px-4">สถานะ</th>
                  <th className="py-3 px-5 text-right">ตรวจสอบ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1F4F8]">
                {filteredJobs.map((j) => (
                  <tr key={j.job_id} className="hover:bg-[#F7F8FA]">
                    <td className="py-3 px-5 font-mono text-[#0F3557] tabular-nums whitespace-nowrap">
                      {j.job_id}
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-[#0F172A]">{j.customer_name}</div>
                      <div className="text-[12px] text-[#64748B]">
                        {j.equipment_type_name} · {j.symptom_label}
                      </div>
                    </td>
                    <td className="py-3 px-4 text-[#475569]">{j.area_name}</td>
                    <td className="py-3 px-4 text-[#475569]">
                      {j.active_assignment ? (
                        <div>
                          <div className="text-[#0F172A]">{j.active_assignment.technician_name}</div>
                          <div className="text-[12px] text-[#64748B]">{j.active_assignment.center_name}</div>
                        </div>
                      ) : (
                        <span className="text-[#64748B]">-</span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-[#0F172A]">
                      {j.active_assignment ? j.active_assignment.match_score : '-'}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <JobStatusText status={j.job_status} />
                    </td>
                    <td className="py-3 px-5 text-right">
                      <button
                        type="button"
                        onClick={() => setSelectedJob(j)}
                        className="text-[#0F3557] hover:underline font-medium whitespace-nowrap"
                      >
                        รายละเอียด
                      </button>
                    </td>
                  </tr>
                ))}
                {filteredJobs.length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-[#64748B]">
                      ไม่พบรายการใบงานที่ตรงกับเงื่อนไขการค้นหา
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="px-5 py-3 border-t border-[#E2E6ED] text-[12px] text-[#64748B]">
            ตามข้อกำหนด SRS-ITR-001 หน้านี้ไม่มีปุ่มเลือกช่างด้วยมือ (No Human-in-the-loop) หากงานติดข้อยกเว้นให้ปรับข้อมูลหลัก พื้นที่บริการ หรือตารางเวลา แล้วระบบจะจับคู่อัตโนมัติใหม่
          </div>
        </div>
      )}

      {/* SECTION 3: MASTER DATA */}
      {section === 'master' && master && (
        <div className="space-y-6">
          <div className="inline-flex items-center gap-1 p-1 bg-[#F1F4F8]">
            {[
              { id: 'areas' as const, label: `พื้นที่บริการ (${master.serviceAreas.length})` },
              { id: 'centers' as const, label: `ศูนย์บริการ (${master.centers.length})` },
              { id: 'techs' as const, label: `ช่างออนไซต์ (${master.technicians.length})` },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setMasterTab(t.id)}
                className={`px-4 py-1.5 text-[13px] font-medium whitespace-nowrap ${
                  masterTab === t.id ? 'bg-white text-[#0F172A] border border-[#E2E6ED]' : 'text-[#475569]'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {masterTab === 'areas' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              <div className="lg:col-span-8 bg-white border border-[#E2E6ED] overflow-x-auto">
                <table className="w-full text-left border-collapse text-[13px]">
                  <thead>
                    <tr className="border-b border-[#E2E6ED] text-[12px] font-medium text-[#64748B]">
                      <th className="py-3 px-5">รหัส</th>
                      <th className="py-3 px-4">พื้นที่รับผิดชอบ</th>
                      <th className="py-3 px-4">ศูนย์บริการ</th>
                      <th className="py-3 px-4">สถานะ</th>
                      <th className="py-3 px-5 text-right">จัดการ</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F4F8]">
                    {master.serviceAreas.map((a) => (
                      <tr key={a.service_area_id}>
                        <td className="py-3 px-5 font-mono text-[12px] text-[#64748B] tabular-nums">
                          {a.service_area_id}
                        </td>
                        <td className="py-3 px-4 text-[#0F172A]">{a.area_name}</td>
                        <td className="py-3 px-4 text-[#475569]">{a.center_name}</td>
                        <td className="py-3 px-4">
                          <span className={a.active ? 'text-[#127475] font-medium' : 'text-[#B91C1C]'}>
                            {a.active ? 'เปิดใช้งาน' : 'ปิดใช้งาน'}
                          </span>
                        </td>
                        <td className="py-3 px-5 text-right">
                          <button
                            type="button"
                            onClick={() => handleToggleArea(a.service_area_id, a.active)}
                            className="text-[#0F3557] hover:underline font-medium"
                          >
                            {a.active ? 'ปิดใช้งาน' : 'เปิดใช้งาน'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <form onSubmit={handleAddArea} className="lg:col-span-4 bg-white border border-[#E2E6ED] p-6 space-y-4">
                <h3 className="text-[15px] font-semibold text-[#0F172A]">เพิ่มพื้นที่บริการใหม่</h3>
                <p className="text-[12px] text-[#64748B]">
                  เมื่อเพิ่มพื้นที่ (เช่น จังหวัดเชียงใหม่) ระบบจะตรวจสอบงาน NO_MATCH_AVAILABLE และจับคู่ใหม่โดยอัตโนมัติ
                </p>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1">ศูนย์บริการ</label>
                  <select
                    value={newAreaCenter}
                    onChange={(e) => setNewAreaCenter(e.target.value)}
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1] bg-white"
                  >
                    {master.centers.map((c) => (
                      <option key={c.center_id} value={c.center_id}>{c.center_name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1">จังหวัด</label>
                  <select
                    value={newAreaProv}
                    onChange={(e) => {
                      setNewAreaProv(e.target.value);
                      setNewAreaDist('');
                    }}
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1] bg-white"
                  >
                    {THAI_AREAS.map((p) => (
                      <option key={p.code} value={p.code}>{p.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1">อำเภอ/เขต (เว้นว่าง = ทั้งจังหวัด)</label>
                  <select
                    value={newAreaDist}
                    onChange={(e) => setNewAreaDist(e.target.value)}
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1] bg-white"
                  >
                    <option value="">ครอบคลุมทั้งจังหวัด</option>
                    {(areaProvObj?.districts ?? []).map((d) => (
                      <option key={d.code} value={d.code}>{d.name}</option>
                    ))}
                  </select>
                </div>
                <button
                  type="submit"
                  className="w-full py-2.5 bg-[#0F3557] hover:bg-[#0A2540] text-white text-[13px] font-medium"
                >
                  เพิ่มพื้นที่และตรวจสอบงานค้าง
                </button>
              </form>
            </div>
          )}

          {masterTab === 'centers' && (
            <div className="bg-white border border-[#E2E6ED] overflow-x-auto">
              <table className="w-full text-left border-collapse text-[13px]">
                <thead>
                  <tr className="border-b border-[#E2E6ED] text-[12px] font-medium text-[#64748B]">
                    <th className="py-3 px-5">รหัสศูนย์</th>
                    <th className="py-3 px-4">ชื่อศูนย์บริการ</th>
                    <th className="py-3 px-4">อุปกรณ์ที่รองรับ</th>
                    <th className="py-3 px-4">สถานะ</th>
                    <th className="py-3 px-5 text-right">จัดการ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F4F8]">
                  {master.centers.map((c) => (
                    <tr key={c.center_id}>
                      <td className="py-3 px-5 font-mono text-[12px] text-[#64748B]">{c.center_id}</td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-[#0F172A]">{c.center_name}</div>
                        <div className="text-[12px] text-[#64748B]">{c.contact_phone}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-[12px] text-[#475569]">
                        {c.supported_equipment_types.join(' · ')}
                      </td>
                      <td className="py-3 px-4">
                        <span className={c.status === 'ACTIVE' ? 'text-[#127475] font-medium' : 'text-[#B91C1C] font-medium'}>
                          {c.status}
                        </span>
                      </td>
                      <td className="py-3 px-5 text-right">
                        <button
                          type="button"
                          onClick={() => handleToggleCenter(c.center_id, c.status)}
                          className="text-[#0F3557] hover:underline font-medium"
                        >
                          {c.status === 'ACTIVE' ? 'ระงับชั่วคราว' : 'เปิดใช้งาน'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {masterTab === 'techs' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              <div className="lg:col-span-8 bg-white border border-[#E2E6ED] overflow-x-auto">
                <table className="w-full text-left border-collapse text-[13px]">
                  <thead>
                    <tr className="border-b border-[#E2E6ED] text-[12px] font-medium text-[#64748B]">
                      <th className="py-3 px-5">รหัส / ชื่อช่าง</th>
                      <th className="py-3 px-4">ศูนย์สังกัด</th>
                      <th className="py-3 px-4">ทักษะ</th>
                      <th className="py-3 px-4 text-right">งาน/ความจุ</th>
                      <th className="py-3 px-4">สถานะ</th>
                      <th className="py-3 px-5 text-right">จัดการ</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F4F8]">
                    {master.technicians.map((t) => (
                      <tr key={t.technician_id}>
                        <td className="py-3 px-5">
                          <div className="font-medium text-[#0F172A]">{t.technician_name}</div>
                          <div className="text-[12px] font-mono text-[#64748B]">{t.technician_id}</div>
                        </td>
                        <td className="py-3 px-4 text-[#475569] text-[12px]">{t.center_name}</td>
                        <td className="py-3 px-4 text-[12px] font-mono text-[#475569]">
                          {t.skills.map((s) => `${s.skill_code}(L${s.skill_level})`).join(' · ')}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums">
                          {t.active_jobs}/{t.max_active_jobs}
                        </td>
                        <td className="py-3 px-4">
                          <span className={t.status === 'ACTIVE' ? 'text-[#127475] font-medium' : 'text-[#9A6A10] font-medium'}>
                            {t.status}
                          </span>
                        </td>
                        <td className="py-3 px-5 text-right">
                          <button
                            type="button"
                            onClick={() => handleToggleTech(t.technician_id, t.status)}
                            className="text-[#0F3557] hover:underline font-medium"
                          >
                            {t.status === 'ACTIVE' ? 'ตั้งเป็นลาพัก' : 'เปิดใช้งาน'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <form onSubmit={handleAddTechnician} className="lg:col-span-4 bg-white border border-[#E2E6ED] p-6 space-y-4">
                <h3 className="text-[15px] font-semibold text-[#0F172A]">เพิ่มช่างออนไซต์</h3>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1">ชื่อ-นามสกุล *</label>
                  <input
                    required
                    type="text"
                    value={newTechName}
                    onChange={(e) => setNewTechName(e.target.value)}
                    placeholder="เช่น ธนัท ภูมิพัฒน์"
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1]"
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1">เบอร์ติดต่อ *</label>
                  <input
                    required
                    type="tel"
                    value={newTechPhone}
                    onChange={(e) => setNewTechPhone(e.target.value)}
                    placeholder="081-999-8888"
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1]"
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1">ศูนย์สังกัด</label>
                  <select
                    value={newTechCenter}
                    onChange={(e) => setNewTechCenter(e.target.value)}
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1] bg-white"
                  >
                    {master.centers.map((c) => (
                      <option key={c.center_id} value={c.center_id}>{c.center_name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">ทักษะหลัก</label>
                  <div className="space-y-1.5">
                    {master.skills.map((sk) => {
                      const active = newTechSkills.includes(sk.skill_code);
                      return (
                        <label key={sk.skill_code} className="flex items-center gap-2 text-[12px] text-[#334155]">
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={() =>
                              setNewTechSkills((prev) =>
                                prev.includes(sk.skill_code)
                                  ? prev.filter((c) => c !== sk.skill_code)
                                  : [...prev, sk.skill_code],
                              )
                            }
                          />
                          <span>{sk.skill_name} ({sk.skill_code})</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
                <button
                  type="submit"
                  className="w-full py-2.5 bg-[#0F3557] hover:bg-[#0A2540] text-white text-[13px] font-medium"
                >
                  บันทึกข้อมูลช่าง
                </button>
              </form>
            </div>
          )}
        </div>
      )}

      {/* SECTION 4: MATCHING RULES VERSIONING & SIMULATOR */}
      {section === 'rules' && master && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
          <div className="xl:col-span-6 space-y-6">
            <form onSubmit={handleSaveRuleVersion} className="bg-white border border-[#E2E6ED] p-6 space-y-5">
              <div className="pb-3 border-b border-[#E2E6ED] flex items-baseline justify-between">
                <div>
                  <h2 className="text-[16px] font-semibold text-[#0F172A]">ตั้งค่ากฎการจับคู่ (Matching Rules)</h2>
                  <p className="text-[12px] text-[#64748B] mt-0.5">ทุกการแก้ไขจะสร้าง Rule Version ใหม่และบันทึกประวัติตรวจสอบย้อนหลัง</p>
                </div>
                <span className="font-mono text-[13px] text-[#0F3557] font-semibold tabular-nums">
                  v{master.activeRules.rule_version}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                {[
                  { label: 'Skill Fit (%)', val: wSkill, set: setWSkill },
                  { label: 'Area Fit (%)', val: wArea, set: setWArea },
                  { label: 'Schedule Fit (%)', val: wSchedule, set: setWSchedule },
                  { label: 'Workload (%)', val: wWorkload, set: setWWorkload },
                  { label: 'Performance (%)', val: wPerf, set: setWPerf },
                ].map((f) => (
                  <div key={f.label}>
                    <label className="block text-[12px] font-medium text-[#334155] mb-1">{f.label}</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={f.val}
                      onChange={(e) => f.set(Number(e.target.value))}
                      className="w-full px-3 py-2 font-mono text-[14px] border border-[#CBD5E1] tabular-nums"
                    />
                  </div>
                ))}
                <div>
                  <label className="block text-[12px] font-medium text-[#334155] mb-1">ผลรวมน้ำหนัก</label>
                  <div
                    className={`px-3 py-2 font-mono text-[14px] border tabular-nums ${
                      weightTotal === 100
                        ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#166534]'
                        : 'bg-[#FEF2F2] border-[#FECACA] text-[#B91C1C]'
                    }`}
                  >
                    {weightTotal}%
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-4 pt-2 border-t border-[#F1F4F8]">
                <div>
                  <label className="block text-[12px] font-medium text-[#334155] mb-1">คะแนนขั้นต่ำ</label>
                  <input
                    type="number"
                    min={40}
                    max={95}
                    value={minScore}
                    onChange={(e) => setMinScore(Number(e.target.value))}
                    className="w-full px-3 py-2 font-mono text-[14px] border border-[#CBD5E1] tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-[#334155] mb-1">Timeout ช่าง (นาที)</label>
                  <input
                    type="number"
                    min={5}
                    max={120}
                    value={timeoutMin}
                    onChange={(e) => setTimeoutMin(Number(e.target.value))}
                    className="w-full px-3 py-2 font-mono text-[14px] border border-[#CBD5E1] tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-[#334155] mb-1">ลองสูงสุด (ราย)</label>
                  <input
                    type="number"
                    min={1}
                    max={6}
                    value={maxAttempts}
                    onChange={(e) => setMaxAttempts(Number(e.target.value))}
                    className="w-full px-3 py-2 font-mono text-[14px] border border-[#CBD5E1] tabular-nums"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[13px] font-medium text-[#334155] mb-1">หมายเหตุการแก้ไขกฎ *</label>
                <input
                  required
                  type="text"
                  value={changeNote}
                  onChange={(e) => setChangeNote(e.target.value)}
                  placeholder="เช่น เพิ่มน้ำหนักพื้นที่เพื่อลดระยะเวลาเดินทาง"
                  className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1]"
                />
              </div>

              <button
                type="submit"
                disabled={weightTotal !== 100}
                className="w-full py-2.5 bg-[#0F3557] hover:bg-[#0A2540] disabled:opacity-50 text-white text-[13px] font-medium"
              >
                บันทึกเป็น Rule Version ใหม่
              </button>
            </form>

            <div className="bg-white border border-[#E2E6ED] p-6">
              <h3 className="text-[15px] font-semibold text-[#0F172A] mb-3">ประวัติเวอร์ชันกฎ</h3>
              <ul className="divide-y divide-[#F1F4F8] text-[13px]">
                {master.ruleHistory.map((h) => (
                  <li key={h.rule_version} className="py-3 flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <span className="font-mono font-semibold text-[#0F3557]">v{h.rule_version}</span>
                      <span className="mx-2 text-[#CBD5E1]">·</span>
                      <span className="text-[#0F172A]">{h.change_note}</span>
                      <div className="text-[12px] text-[#64748B] font-mono mt-0.5 tabular-nums">
                        Skill {h.weights.skill_fit}% · Area {h.weights.area_fit}% · Sched {h.weights.schedule_fit}% · Load {h.weights.workload_balance}% · Perf {h.weights.service_performance}% · Min {h.min_match_score}
                      </div>
                    </div>
                    <span className="text-[12px] text-[#64748B] tabular-nums">{formatThaiDateTime(h.effective_from)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <div className="xl:col-span-6 space-y-6">
            <form onSubmit={handleSimulate} className="bg-white border border-[#E2E6ED] p-6 space-y-4">
              <div className="pb-3 border-b border-[#E2E6ED]">
                <h2 className="text-[16px] font-semibold text-[#0F172A]">ตัวจำลองผลการจับคู่ (Dry-Run Simulator)</h2>
                <p className="text-[12px] text-[#64748B] mt-0.5">ทดสอบผล HC-01–HC-09 และอันดับคะแนนโดยไม่สร้างใบงานจริง</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[12px] font-medium text-[#334155] mb-1">ประเภทอุปกรณ์</label>
                  <select
                    value={simEq}
                    onChange={(e) => setSimEq(e.target.value)}
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1] bg-white"
                  >
                    {master.equipmentTypes.map((eq) => (
                      <option key={eq.equipment_type_id} value={eq.equipment_type_id}>
                        {eq.equipment_type_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-[#334155] mb-1">อาการเสีย</label>
                  <select
                    value={simSym}
                    onChange={(e) => setSimSym(e.target.value)}
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1] bg-white"
                  >
                    {simSymptoms.map((s) => (
                      <option key={s.symptom_code} value={s.symptom_code}>{s.symptom_label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-[#334155] mb-1">จังหวัด</label>
                  <select
                    value={simProv}
                    onChange={(e) => {
                      const p = THAI_AREAS.find((item) => item.code === e.target.value);
                      setSimProv(e.target.value);
                      setSimDist(p?.districts[0]?.code ?? '');
                      setSimSub(p?.districts[0]?.subdistricts[0]?.code ?? '');
                    }}
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1] bg-white"
                  >
                    {THAI_AREAS.map((p) => (
                      <option key={p.code} value={p.code}>{p.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-[#334155] mb-1">อำเภอ/เขต</label>
                  <select
                    value={simDist}
                    onChange={(e) => {
                      const d = simProvObj?.districts.find((item) => item.code === e.target.value);
                      setSimDist(e.target.value);
                      setSimSub(d?.subdistricts[0]?.code ?? '');
                    }}
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1] bg-white"
                  >
                    {(simProvObj?.districts ?? []).map((d) => (
                      <option key={d.code} value={d.code}>{d.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-[#334155] mb-1">ตำบล/แขวง</label>
                  <select
                    value={simSub}
                    onChange={(e) => setSimSub(e.target.value)}
                    className="w-full px-3 py-2 text-[13px] border border-[#CBD5E1] bg-white"
                  >
                    {(simDistObj?.subdistricts ?? []).map((s) => (
                      <option key={s.code} value={s.code}>{s.name}</option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[12px] font-medium text-[#334155] mb-1">วันที่</label>
                    <input
                      type="date"
                      value={simDate}
                      onChange={(e) => setSimDate(e.target.value)}
                      className="w-full px-2 py-2 text-[12px] font-mono border border-[#CBD5E1]"
                    />
                  </div>
                  <div>
                    <label className="block text-[12px] font-medium text-[#334155] mb-1">ช่วงเวลา</label>
                    <select
                      value={simSlot}
                      onChange={(e) => setSimSlot(e.target.value as TimeSlotCode)}
                      className="w-full px-2 py-2 text-[12px] border border-[#CBD5E1] bg-white"
                    >
                      {Object.values(TIME_SLOT_META).map((s) => (
                        <option key={s.code} value={s.code}>{s.code}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
              <button
                type="submit"
                className="w-full py-2.5 border border-[#0F3557] text-[#0F3557] hover:bg-[#F1F4F8] text-[13px] font-medium"
              >
                จำลองการจับคู่และจัดอันดับช่าง
              </button>
            </form>

            {simResult && (
              <div className="bg-white border border-[#E2E6ED] p-6 space-y-5">
                <div className="flex items-center justify-between border-b border-[#E2E6ED] pb-3">
                  <div>
                    <p className="text-[12px] text-[#64748B]">
                      ทักษะที่ต้องการ: <span className="font-mono text-[#0F172A]">{simResult.required_skill_codes.join(', ')}</span>
                    </p>
                    <h3 className="text-[15px] font-semibold text-[#0F172A] mt-0.5">
                      ผลจำลอง: {simResult.evaluation.selected ? `เลือก ${simResult.evaluation.selected.technician_name}` : simResult.evaluation.outcome_status}
                    </h3>
                  </div>
                  <span className="text-[12px] font-mono text-[#64748B] tabular-nums">
                    v{simResult.evaluation.rule_version} · {simResult.evaluation.processing_ms}ms
                  </span>
                </div>

                {simResult.evaluation.ranked_eligible.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[12px] font-medium text-[#127475]">
                      ผ่านเกณฑ์ ({simResult.evaluation.ranked_eligible.length} ราย)
                    </p>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-[12px]">
                        <thead>
                          <tr className="border-b border-[#E2E6ED] text-[#64748B]">
                            <th className="py-2 pr-2">#</th>
                            <th className="py-2 px-2">ช่าง</th>
                            <th className="py-2 px-2 text-right">Skill</th>
                            <th className="py-2 px-2 text-right">Area</th>
                            <th className="py-2 px-2 text-right">Sched</th>
                            <th className="py-2 px-2 text-right">Load</th>
                            <th className="py-2 px-2 text-right">Perf</th>
                            <th className="py-2 pl-2 text-right">รวม</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#F1F4F8] font-mono tabular-nums">
                          {simResult.evaluation.ranked_eligible.map((c, idx) => (
                            <tr key={c.technician_id}>
                              <td className="py-2 pr-2 text-[#64748B]">{idx + 1}</td>
                              <td className="py-2 px-2 font-sans text-[#0F172A]">{c.technician_name}</td>
                              <td className="py-2 px-2 text-right">{c.skill_score}</td>
                              <td className="py-2 px-2 text-right">{c.area_score}</td>
                              <td className="py-2 px-2 text-right">{c.schedule_score}</td>
                              <td className="py-2 px-2 text-right">{c.workload_score}</td>
                              <td className="py-2 px-2 text-right">{c.service_performance_score}</td>
                              <td className="py-2 pl-2 text-right font-semibold text-[#0F3557]">{c.total_score}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {simResult.evaluation.rejected_candidates.length > 0 && (
                  <div className="space-y-2 pt-3 border-t border-[#E2E6ED]">
                    <p className="text-[12px] font-medium text-[#B91C1C]">
                      ไม่ผ่าน Hard Constraints ({simResult.evaluation.rejected_candidates.length} ราย)
                    </p>
                    <ul className="space-y-1.5 text-[12px]">
                      {simResult.evaluation.rejected_candidates.map((r) => (
                        <li key={r.technician_id} className="flex flex-wrap items-baseline justify-between gap-2 text-[#475569]">
                          <span className="font-medium text-[#0F172A]">{r.technician_name}</span>
                          <span className="text-[#B91C1C]">
                            {r.failed_constraints.map((f) => `${f.code}: ${REASON_CODE_LABEL[f.reason_code] ?? f.message}`).join(' · ')}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SECTION 5: AUDIT & NOTIFICATION LOGS */}
      {section === 'logs' && (
        <div className="space-y-6">
          <div className="bg-white border border-[#E2E6ED]">
            <div className="p-5 border-b border-[#E2E6ED] flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-[16px] font-semibold text-[#0F172A]">System Audit Logs</h2>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.target.value)}
                  placeholder="ค้นหา Event / Entity / Correlation ID"
                  className="px-3 py-1.5 text-[13px] border border-[#CBD5E1] outline-none"
                />
                <select
                  value={logEventFilter}
                  onChange={(e) => setLogEventFilter(e.target.value)}
                  className="px-3 py-1.5 text-[13px] border border-[#CBD5E1] bg-white"
                >
                  <option value="ALL">ทุกเหตุการณ์</option>
                  {['JOB_CREATED', 'VALIDATION_FAILED', 'MATCH_COMPLETED', 'MATCH_NO_RESULT', 'JOB_ASSIGNED', 'TECHNICIAN_ACCEPTED', 'TECHNICIAN_DECLINED', 'JOB_STATUS_CHANGED', 'MATCHING_RULE_CHANGED', 'MASTER_DATA_CHANGED'].map((ev) => (
                    <option key={ev} value={ev}>{ev}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[12px]">
                <thead>
                  <tr className="border-b border-[#E2E6ED] text-[#64748B]">
                    <th className="py-2.5 px-5">เวลา</th>
                    <th className="py-2.5 px-3">Event</th>
                    <th className="py-2.5 px-3">Entity</th>
                    <th className="py-2.5 px-3">ผู้ดำเนินการ</th>
                    <th className="py-2.5 px-3">ผลลัพธ์</th>
                    <th className="py-2.5 px-5">Correlation ID</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F4F8] font-mono tabular-nums">
                  {filteredLogs.map((l) => (
                    <tr key={l.log_id} className="hover:bg-[#F7F8FA]">
                      <td className="py-2.5 px-5 whitespace-nowrap text-[#64748B]">
                        {formatThaiDateTime(l.event_time)}
                      </td>
                      <td className="py-2.5 px-3 text-[#0F172A]">{l.event_type}</td>
                      <td className="py-2.5 px-3 text-[#0F3557]">{l.entity_id}</td>
                      <td className="py-2.5 px-3 font-sans text-[#475569]">{l.actor_type} ({l.actor_id})</td>
                      <td className="py-2.5 px-3">
                        <span
                          className={
                            l.result === 'SUCCESS'
                              ? 'text-[#127475]'
                              : l.result === 'RETRIED'
                                ? 'text-[#9A6A10]'
                                : 'text-[#B91C1C]'
                          }
                        >
                          {l.result}
                        </span>
                      </td>
                      <td className="py-2.5 px-5 text-[#64748B]">{l.correlation_id}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-[#E2E6ED]">
            <div className="p-5 border-b border-[#E2E6ED]">
              <h2 className="text-[16px] font-semibold text-[#0F172A]">Notification Logs</h2>
            </div>
            <ul className="divide-y divide-[#F1F4F8] text-[13px]">
              {notificationLogs.slice(0, 12).map((n) => (
                <li key={n.notification_id} className="px-5 py-3 flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <span className="font-mono text-[12px] text-[#0F3557] mr-2">{n.job_id}</span>
                    <span className="text-[#0F172A]">{n.summary}</span>
                  </div>
                  <span className="text-[12px] text-[#64748B] font-mono tabular-nums whitespace-nowrap">
                    {n.recipient_type} · {n.channel} · {formatThaiDateTime(n.sent_at)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* JOB TRACEABILITY MODAL */}
      {selectedJob && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white border border-[#E2E6ED] max-w-2xl w-full max-h-[85vh] overflow-y-auto p-6 space-y-5">
            <div className="flex items-start justify-between gap-4 border-b border-[#E2E6ED] pb-3">
              <div>
                <p className="text-[12px] font-mono text-[#64748B]">{selectedJob.job_id}</p>
                <h3 className="text-[19px] font-semibold text-[#0F172A]">{selectedJob.customer_name}</h3>
                <div className="flex items-center gap-2 text-[13px] mt-1">
                  <JobStatusText status={selectedJob.job_status} />
                  <span aria-hidden="true" className="text-[#CBD5E1]">·</span>
                  <UrgencyText urgency={selectedJob.urgency} />
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedJob(null)}
                className="px-3 py-1.5 border border-[#CBD5E1] text-[13px] text-[#475569]"
              >
                ปิด
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-[13px]">
              <div>
                <p className="text-[12px] text-[#64748B]">อุปกรณ์ / อาการเสีย</p>
                <p className="text-[#0F172A] font-medium">{selectedJob.equipment_type_name}</p>
                <p className="text-[#475569]">{selectedJob.symptom_label} — {selectedJob.symptom_detail}</p>
              </div>
              <div>
                <p className="text-[12px] text-[#64748B]">พื้นที่ / วันนัดหมาย</p>
                <p className="text-[#0F172A]">{selectedJob.area_name}</p>
                <p className="text-[#475569] tabular-nums">
                  {formatThaiDate(selectedJob.preferred_date)} · {TIME_SLOT_META[selectedJob.preferred_time_slot]?.label}
                </p>
              </div>
            </div>

            {selectedJob.active_assignment ? (
              <div className="pt-4 border-t border-[#E2E6ED] space-y-3">
                <div className="flex items-baseline justify-between">
                  <h4 className="text-[14px] font-semibold text-[#0F172A]">
                    ผลจับคู่: {selectedJob.active_assignment.technician_name}
                  </h4>
                  <span className="font-mono text-[16px] font-semibold text-[#0F3557] tabular-nums">
                    {selectedJob.active_assignment.match_score}/100
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <ScoreBar label="Skill Fit" value={selectedJob.active_assignment.skill_score} />
                  <ScoreBar label="Area Fit" value={selectedJob.active_assignment.area_score} />
                  <ScoreBar label="Schedule Fit" value={selectedJob.active_assignment.schedule_score} />
                  <ScoreBar label="Workload Balance" value={selectedJob.active_assignment.workload_score} />
                  <ScoreBar label="Service Performance" value={selectedJob.active_assignment.service_performance_score} />
                </div>
                <ReasonSummary codes={selectedJob.active_assignment.reason_codes} />
              </div>
            ) : (
              <div className="pt-4 border-t border-[#E2E6ED]">
                <p className="text-[12px] text-[#64748B] mb-1">เหตุผลที่ยังไม่มอบหมายช่าง</p>
                <ReasonSummary codes={selectedJob.reason_codes} />
              </div>
            )}

            {selectedJob.assignment_history.length > 0 && (
              <div className="pt-4 border-t border-[#E2E6ED]">
                <h4 className="text-[14px] font-semibold text-[#0F172A] mb-2">ประวัติการมอบหมาย (Retry Trace)</h4>
                <ul className="space-y-2 text-[12px]">
                  {selectedJob.assignment_history.map((h) => (
                    <li key={h.assignment_id} className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#F1F4F8]">
                      <span>
                        <span className="font-mono text-[#0F3557] mr-2">{h.assignment_id}</span>
                        {h.technician_name} ({h.assignment_status})
                        {h.decline_reason_code ? ` · ${h.decline_reason_code}` : ''}
                      </span>
                      <span className="font-mono text-[#64748B] tabular-nums">
                        Score {h.match_score} · Retry #{h.retry_count}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
