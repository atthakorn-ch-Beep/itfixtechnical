import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowRight, CheckCircle2, Search, Wrench } from 'lucide-react';
import {
  TIME_SLOT_META,
  URGENCY_LABEL,
} from '../shared/srs';
import type {
  EquipmentTypeRecord,
  JobStatus,
  SymptomCatalogRecord,
  ThaiProvince,
  TimeSlotCode,
  Urgency,
} from '../shared/srs';
import { apiRequest } from '../lib/api';
import type { AuthUser } from '../lib/api';
import {
  formatThaiDate,
  formatThaiDateTime,
  JobStatusText,
  ReasonSummary,
  ScoreBar,
  UrgencyText,
} from './ui/StatusText';

interface TrackingResponse {
  job_id: string;
  job_status: JobStatus;
  urgency: Urgency;
  equipment_type_name: string;
  brand?: string;
  model?: string;
  symptom_code: string;
  symptom_label: string;
  symptom_detail: string;
  area_name: string;
  preferred_date: string;
  preferred_time_slot: TimeSlotCode;
  alternate_time_slots: TimeSlotCode[];
  masked_phone: string;
  masked_email: string;
  reason_codes: string[];
  matched_rule_version?: string;
  resolution_note?: string;
  created_at: string;
  updated_at: string;
  assignment: {
    assignment_id: string;
    assignment_status: string;
    center_name: string;
    technician_name: string;
    match_score: number;
    skill_score: number;
    area_score: number;
    schedule_score: number;
    workload_score: number;
    service_performance_score: number;
    booked_date: string;
    booked_slot_code: TimeSlotCode;
    reason_codes: string[];
    rule_version: string;
    response_due_at?: string;
  } | null;
  timeline: { event_type: string; event_time: string; result: string; reason_code?: string }[];
  notifications: { notification_id: string; summary: string; sent_at: string }[];
}

interface CustomerJobItem {
  job_id: string;
  job_status: JobStatus;
  equipment_type_name: string;
  symptom_label: string;
  area_name: string;
  preferred_date: string;
  preferred_time_slot: TimeSlotCode;
  created_at: string;
  active_assignment: { technician_name: string; center_name: string; match_score: number } | null;
}

interface CustomerPortalProps {
  user: AuthUser | null;
  initialTab?: 'intake' | 'track' | 'my-jobs';
  initialTrackJobId?: string;
}

function getTodayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

const EVENT_THAI: Record<string, string> = {
  JOB_CREATED: 'สร้างใบแจ้งซ่อม',
  VALIDATION_FAILED: 'ข้อมูลไม่ผ่านการตรวจสอบ',
  MATCH_COMPLETED: 'ประมวลผลกฎจับคู่เสร็จสิ้น',
  MATCH_NO_RESULT: 'ไม่พบผู้ให้บริการที่ผ่านเกณฑ์',
  JOB_ASSIGNED: 'มอบหมายช่างอัตโนมัติสำเร็จ',
  TECHNICIAN_ACCEPTED: 'ช่างตอบรับงานแล้ว',
  TECHNICIAN_DECLINED: 'ช่างปฏิเสธงาน — เริ่มค้นหาลำดับถัดไป',
  JOB_STATUS_CHANGED: 'อัปเดตสถานะงาน',
};

export function CustomerPortal({
  user,
  initialTab = 'intake',
  initialTrackJobId = '',
}: CustomerPortalProps) {
  const [tab, setTab] = useState<'intake' | 'track' | 'my-jobs'>(initialTab);
  const [heroImgFailed, setHeroImgFailed] = useState(false);

  // Master data
  const [equipmentTypes, setEquipmentTypes] = useState<EquipmentTypeRecord[]>([]);
  const [symptoms, setSymptoms] = useState<SymptomCatalogRecord[]>([]);
  const [provinces, setProvinces] = useState<ThaiProvince[]>([]);

  // Intake form state
  const [customerType, setCustomerType] = useState<'INDIVIDUAL' | 'COMPANY'>('COMPANY');
  const [customerName, setCustomerName] = useState(user?.role === 'CUSTOMER' ? user.display_name : '');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState(user?.role === 'CUSTOMER' ? user.email : '');
  const [equipmentTypeId, setEquipmentTypeId] = useState('EQ-001');
  const [brand, setBrand] = useState('');
  const [model, setModel] = useState('');
  const [serialNo, setSerialNo] = useState('');
  const [symptomCode, setSymptomCode] = useState('BOOT_FAILURE');
  const [symptomDetail, setSymptomDetail] = useState('');
  const [provinceCode, setProvinceCode] = useState('10');
  const [districtCode, setDistrictCode] = useState('1004');
  const [subdistrictCode, setSubdistrictCode] = useState('100402');
  const [addressDetail, setAddressDetail] = useState('');
  const [preferredDate, setPreferredDate] = useState(getTodayIso());
  const [preferredTimeSlot, setPreferredTimeSlot] = useState<TimeSlotCode>('SLOT-AM');
  const [alternateTimeSlots, setAlternateTimeSlots] = useState<TimeSlotCode[]>(['SLOT-PM']);
  const [urgency, setUrgency] = useState<Urgency>('NORMAL');

  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [createResult, setCreateResult] = useState<{
    jobId: string;
    jobStatus: JobStatus;
    clarificationPrompt?: string;
    matching?: {
      rule_version: string;
      min_match_score: number;
      selected: {
        technician_name: string;
        center_name: string;
        total_score: number;
        skill_score: number;
        area_score: number;
        schedule_score: number;
        workload_score: number;
        service_performance_score: number;
        reason_codes: string[];
      } | null;
      summary_reason_codes: string[];
    };
  } | null>(null);

  // Tracking state
  const [trackInput, setTrackInput] = useState(initialTrackJobId || 'JOB-000001');
  const [tracking, setTracking] = useState<TrackingResponse | null>(null);
  const [trackError, setTrackError] = useState('');
  const [trackLoading, setTrackLoading] = useState(false);
  const [clarifyText, setClarifyText] = useState('');
  const [clarifyDate, setClarifyDate] = useState(getTodayIso());
  const [clarifySlot, setClarifySlot] = useState<TimeSlotCode>('SLOT-PM');
  const [clarifyBusy, setClarifyBusy] = useState(false);

  // My Jobs state (authenticated customer)
  const [myJobs, setMyJobs] = useState<CustomerJobItem[]>([]);
  const [myJobsLoading, setMyJobsLoading] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    Promise.all([
      apiRequest<{ items: EquipmentTypeRecord[] }>('/api/v1/master/equipment-types'),
      apiRequest<{ items: SymptomCatalogRecord[] }>('/api/v1/master/symptoms'),
      apiRequest<{ provinces: ThaiProvince[] }>('/api/v1/master/thai-areas'),
    ])
      .then(([eqRes, symRes, areaRes]) => {
        setEquipmentTypes(eqRes.items);
        setSymptoms(symRes.items);
        setProvinces(areaRes.provinces);
      })
      .catch(() => undefined);
  }, []);

  const filteredSymptoms = useMemo(
    () => symptoms.filter((s) => s.equipment_type_id === equipmentTypeId),
    [symptoms, equipmentTypeId],
  );

  useEffect(() => {
    if (filteredSymptoms.length > 0 && !filteredSymptoms.some((s) => s.symptom_code === symptomCode)) {
      setSymptomCode(filteredSymptoms[0].symptom_code);
    }
  }, [filteredSymptoms, symptomCode]);

  const currentProvince = useMemo(
    () => provinces.find((p) => p.code === provinceCode) ?? null,
    [provinces, provinceCode],
  );
  const currentDistrict = useMemo(
    () => currentProvince?.districts.find((d) => d.code === districtCode) ?? null,
    [currentProvince, districtCode],
  );

  useEffect(() => {
    if (!currentProvince) return;
    if (!currentProvince.districts.some((d) => d.code === districtCode)) {
      const nextDist = currentProvince.districts[0];
      setDistrictCode(nextDist?.code ?? '');
      setSubdistrictCode(nextDist?.subdistricts[0]?.code ?? '');
    }
  }, [currentProvince, districtCode]);

  useEffect(() => {
    if (!currentDistrict) return;
    if (!currentDistrict.subdistricts.some((s) => s.code === subdistrictCode)) {
      setSubdistrictCode(currentDistrict.subdistricts[0]?.code ?? '');
    }
  }, [currentDistrict, subdistrictCode]);

  async function lookupJob(jobIdToFetch: string) {
    const clean = jobIdToFetch.trim().toUpperCase();
    if (!clean) return;
    setTrackLoading(true);
    setTrackError('');
    try {
      const data = await apiRequest<TrackingResponse>(`/api/v1/jobs/${encodeURIComponent(clean)}/tracking`);
      setTracking(data);
      setClarifyText(data.symptom_detail);
      setClarifyDate(data.preferred_date);
      setClarifySlot(data.preferred_time_slot);
    } catch (err) {
      setTracking(null);
      setTrackError((err as Error).message);
    } finally {
      setTrackLoading(false);
    }
  }

  useEffect(() => {
    if (tab === 'track' && !tracking) {
      lookupJob(trackInput);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  useEffect(() => {
    if (tab === 'my-jobs' && user?.role === 'CUSTOMER') {
      setMyJobsLoading(true);
      apiRequest<{ items: CustomerJobItem[] }>('/api/v1/jobs?limit=30')
        .then((res) => setMyJobs(res.items))
        .catch(() => setMyJobs([]))
        .finally(() => setMyJobsLoading(false));
    }
  }, [tab, user]);

  function toggleAltSlot(code: TimeSlotCode) {
    setAlternateTimeSlots((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code],
    );
  }

  async function handleSubmitJob(e: FormEvent) {
    e.preventDefault();
    setSubmitError('');
    setSubmitting(true);
    const idempotencyKey = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      const res = await apiRequest<{
        jobId: string;
        jobStatus: JobStatus;
        clarificationPrompt?: string;
        matching?: NonNullable<typeof createResult>['matching'];
      }>('/api/v1/jobs', {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({
          customerType,
          customerName,
          phone,
          email,
          equipmentTypeId,
          brand,
          model,
          serialNo,
          symptomCode,
          symptomDetail,
          provinceCode,
          districtCode,
          subdistrictCode,
          addressDetail,
          preferredDate,
          preferredTimeSlot,
          alternateTimeSlots: alternateTimeSlots.filter((s) => s !== preferredTimeSlot),
          urgency,
        }),
      });
      setCreateResult(res);
      setTrackInput(res.jobId);
    } catch (err) {
      setSubmitError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleUpdateClarification(e: FormEvent) {
    e.preventDefault();
    if (!tracking) return;
    setClarifyBusy(true);
    setTrackError('');
    try {
      await apiRequest(`/api/v1/jobs/${encodeURIComponent(tracking.job_id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          symptomDetail: clarifyText,
          preferredDate: clarifyDate,
          preferredTimeSlot: clarifySlot,
        }),
      });
      await lookupJob(tracking.job_id);
    } catch (err) {
      setTrackError((err as Error).message);
    } finally {
      setClarifyBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Compact Editorial Intro Split */}
      <div className="bg-white border border-[#E2E6ED] grid grid-cols-1 lg:grid-cols-12 items-stretch overflow-hidden">
        <div className="lg:col-span-7 p-6 lg:p-8 flex flex-col justify-between">
          <div>
            <p className="text-[12px] font-medium text-[#0F3557] mb-2">
              พอร์ทัลลูกค้า · ระบบจับคู่และมอบหมายช่างอัตโนมัติ
            </p>
            <h1 className="text-[26px] lg:text-[30px] font-semibold text-[#0F172A] leading-tight tracking-tight [text-wrap:balance]">
              แจ้งซ่อมอุปกรณ์ IT พร้อมจับคู่ช่างออนไซต์ตามพื้นที่และทักษะทันที
            </h1>
            <p className="text-[14px] text-[#475569] mt-3 leading-relaxed max-w-2xl">
              ระบบตรวจสอบความครบถ้วนของข้อมูล จำแนกทักษะช่างที่จำเป็น คัดกรองเงื่อนไขบังคับ 9 ข้อ (HC-01–HC-09)
              และคำนวณคะแนนเพื่อสร้างใบมอบหมายงานอัตโนมัติโดยไม่ต้องรอเจ้าหน้าที่คัดเลือก
            </p>
          </div>

          <div className="mt-6 pt-5 border-t border-[#E2E6ED] flex flex-wrap items-center gap-1 bg-transparent">
            <div className="inline-flex items-center gap-1 p-1 bg-[#F1F4F8]">
              <button
                type="button"
                onClick={() => setTab('intake')}
                className={`px-4 py-2 text-[13px] font-medium whitespace-nowrap transition-colors ${
                  tab === 'intake'
                    ? 'bg-white text-[#0F172A] border border-[#E2E6ED]'
                    : 'text-[#475569] hover:text-[#0F172A]'
                }`}
              >
                แจ้งซ่อมใหม่
              </button>
              <button
                type="button"
                onClick={() => setTab('track')}
                className={`px-4 py-2 text-[13px] font-medium whitespace-nowrap transition-colors ${
                  tab === 'track'
                    ? 'bg-white text-[#0F172A] border border-[#E2E6ED]'
                    : 'text-[#475569] hover:text-[#0F172A]'
                }`}
              >
                ติดตามสถานะใบงาน
              </button>
              {user?.role === 'CUSTOMER' && (
                <button
                  type="button"
                  onClick={() => setTab('my-jobs')}
                  className={`px-4 py-2 text-[13px] font-medium whitespace-nowrap transition-colors ${
                    tab === 'my-jobs'
                      ? 'bg-white text-[#0F172A] border border-[#E2E6ED]'
                      : 'text-[#475569] hover:text-[#0F172A]'
                  }`}
                >
                  งานแจ้งซ่อมของฉัน
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="lg:col-span-5 relative min-h-[200px] lg:min-h-full bg-[#E2E6ED]">
          {!heroImgFailed ? (
            <img
              src="/src/assets/images/it_onsite_service_hero_1798260898737.jpg"
              alt="ช่างเทคนิคไอทีกำลังตรวจสอบโน้ตบุ๊กและสวิตช์เครือข่าย"
              referrerPolicy="no-referrer"
              onError={() => setHeroImgFailed(true)}
              className="w-full h-full object-cover lg:absolute lg:inset-0"
            />
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center p-6 bg-gradient-to-br from-[#0F3557] to-[#1E4B75] text-white">
              <Wrench className="w-8 h-8 mb-2 opacity-90" />
              <span className="text-[13px] opacity-90">IT Onsite Dispatch</span>
            </div>
          )}
        </div>
      </div>

      {/* TAB 1: INTAKE FORM */}
      {tab === 'intake' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
          <form onSubmit={handleSubmitJob} className="xl:col-span-8 bg-white border border-[#E2E6ED] p-6 lg:p-8 space-y-8">
            {/* Section 1 */}
            <section className="space-y-4">
              <div className="pb-2 border-b border-[#E2E6ED]">
                <h2 className="text-[16px] font-semibold text-[#0F172A]">01. ข้อมูลผู้แจ้งซ่อม</h2>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">ประเภทลูกค้า</label>
                  <select
                    value={customerType}
                    onChange={(e) => setCustomerType(e.target.value as 'INDIVIDUAL' | 'COMPANY')}
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  >
                    <option value="COMPANY">นิติบุคคล / บริษัท</option>
                    <option value="INDIVIDUAL">บุคคลธรรมดา</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">ชื่อผู้แจ้ง / ชื่อองค์กร *</label>
                  <input
                    required
                    type="text"
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="เช่น บริษัท ไทยเทค จำกัด"
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">เบอร์โทรศัพท์ติดต่อ *</label>
                  <input
                    required
                    type="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="081-234-5678"
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">อีเมลรับแจ้งสถานะ</label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="it@company.co.th"
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  />
                </div>
              </div>
            </section>

            {/* Section 2 */}
            <section className="space-y-4">
              <div className="pb-2 border-b border-[#E2E6ED]">
                <h2 className="text-[16px] font-semibold text-[#0F172A]">02. อุปกรณ์และอาการเสีย</h2>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">ประเภทอุปกรณ์ *</label>
                  <select
                    value={equipmentTypeId}
                    onChange={(e) => setEquipmentTypeId(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  >
                    {equipmentTypes.map((eq) => (
                      <option key={eq.equipment_type_id} value={eq.equipment_type_id}>
                        {eq.equipment_type_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">อาการเสียมาตรฐาน *</label>
                  <select
                    value={symptomCode}
                    onChange={(e) => setSymptomCode(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  >
                    {filteredSymptoms.map((s) => (
                      <option key={s.symptom_code} value={s.symptom_code}>
                        {s.symptom_label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">ยี่ห้อ (Brand)</label>
                  <input
                    type="text"
                    value={brand}
                    onChange={(e) => setBrand(e.target.value)}
                    placeholder="เช่น Lenovo, Dell, HP, Cisco"
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[13px] font-medium text-[#334155] mb-1.5">รุ่น (Model)</label>
                    <input
                      type="text"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="ThinkPad X1"
                      className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[13px] font-medium text-[#334155] mb-1.5">Serial No.</label>
                    <input
                      type="text"
                      value={serialNo}
                      onChange={(e) => setSerialNo(e.target.value)}
                      placeholder="ตัวเลือกเสริม"
                      className="w-full px-3.5 py-2.5 text-[14px] font-mono bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                    />
                  </div>
                </div>
                <div className="md:col-span-2">
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">รายละเอียดอาการเสีย *</label>
                  <textarea
                    required
                    rows={3}
                    value={symptomDetail}
                    onChange={(e) => setSymptomDetail(e.target.value)}
                    placeholder="ระบุอาการที่พบ ไฟเตือน หรือข้อความผิดพลาดบนหน้าจอ"
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  />
                </div>
              </div>
            </section>

            {/* Section 3 */}
            <section className="space-y-4">
              <div className="pb-2 border-b border-[#E2E6ED]">
                <h2 className="text-[16px] font-semibold text-[#0F172A]">03. พื้นที่ให้บริการและเวลานัดหมาย</h2>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">จังหวัด *</label>
                  <select
                    value={provinceCode}
                    onChange={(e) => setProvinceCode(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  >
                    {provinces.map((p) => (
                      <option key={p.code} value={p.code}>{p.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">เขต / อำเภอ *</label>
                  <select
                    value={districtCode}
                    onChange={(e) => setDistrictCode(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  >
                    {(currentProvince?.districts ?? []).map((d) => (
                      <option key={d.code} value={d.code}>{d.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">แขวง / ตำบล</label>
                  <select
                    value={subdistrictCode}
                    onChange={(e) => setSubdistrictCode(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  >
                    {(currentDistrict?.subdistricts ?? []).map((s) => (
                      <option key={s.code} value={s.code}>{s.name}</option>
                    ))}
                  </select>
                </div>
                <div className="md:col-span-3">
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">อาคาร / ชั้น / ถนน *</label>
                  <input
                    required
                    type="text"
                    value={addressDetail}
                    onChange={(e) => setAddressDetail(e.target.value)}
                    placeholder="เช่น ชั้น 12 อาคารสีลมคอมเพล็กซ์ ถ.สีลม"
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">วันที่ต้องการ *</label>
                  <input
                    required
                    type="date"
                    min={getTodayIso()}
                    value={preferredDate}
                    onChange={(e) => setPreferredDate(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[14px] font-mono bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">ช่วงเวลาหลัก *</label>
                  <select
                    value={preferredTimeSlot}
                    onChange={(e) => setPreferredTimeSlot(e.target.value as TimeSlotCode)}
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  >
                    {Object.values(TIME_SLOT_META).map((slot) => (
                      <option key={slot.code} value={slot.code}>{slot.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#334155] mb-1.5">ระดับความเร่งด่วน</label>
                  <select
                    value={urgency}
                    onChange={(e) => setUrgency(e.target.value as Urgency)}
                    className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  >
                    {Object.entries(URGENCY_LABEL).map(([code, label]) => (
                      <option key={code} value={code}>{label}</option>
                    ))}
                  </select>
                </div>
                <div className="md:col-span-3">
                  <span className="block text-[13px] font-medium text-[#334155] mb-2">
                    ช่วงเวลาสำรองที่ยินยอม (กรณีช่วงเวลาหลักไม่ว่าง)
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {Object.values(TIME_SLOT_META)
                      .filter((s) => s.code !== preferredTimeSlot)
                      .map((slot) => {
                        const checked = alternateTimeSlots.includes(slot.code);
                        return (
                          <button
                            key={slot.code}
                            type="button"
                            onClick={() => toggleAltSlot(slot.code)}
                            className={`px-3.5 py-2 text-[13px] border transition-colors whitespace-nowrap ${
                              checked
                                ? 'bg-[#0F3557] text-white border-[#0F3557]'
                                : 'bg-white text-[#475569] border-[#CBD5E1] hover:border-[#0F3557]'
                            }`}
                          >
                            {slot.label}
                          </button>
                        );
                      })}
                  </div>
                </div>
              </div>
            </section>

            {submitError && (
              <div className="p-3.5 bg-[#FEF2F2] border border-[#FECACA] text-[13px] text-[#991B1B]">
                {submitError}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-4 pt-4 border-t border-[#E2E6ED]">
              <p className="text-[12px] text-[#64748B]">
                ระบบสร้าง Idempotency Key อัตโนมัติเพื่อป้องกันการส่งใบงานซ้ำ
              </p>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-2 px-6 py-2.5 bg-[#0F3557] hover:bg-[#0A2540] disabled:opacity-60 text-white text-[14px] font-medium transition-colors whitespace-nowrap"
              >
                <span>{submitting ? 'กำลังตรวจสอบและจับคู่ช่าง...' : 'ส่งใบแจ้งซ่อมและจับคู่อัตโนมัติ'}</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </form>

          {/* Right Panel: Live Matching Result or Process Summary */}
          <aside className="xl:col-span-4 space-y-4">
            {createResult ? (
              <div className="bg-white border border-[#E2E6ED] p-6 space-y-5">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-[#127475] shrink-0 mt-0.5" />
                  <div>
                    <p className="text-[12px] text-[#64748B]">สร้างใบงานเรียบร้อยแล้ว</p>
                    <p className="text-[20px] font-mono font-semibold text-[#0F172A] tabular-nums">
                      {createResult.jobId}
                    </p>
                    <div className="mt-1">
                      <JobStatusText status={createResult.jobStatus} className="text-[14px]" />
                    </div>
                  </div>
                </div>

                {createResult.clarificationPrompt && (
                  <div className="p-3.5 bg-[#FFFBEB] border border-[#FDE68A] text-[13px] text-[#92400E] leading-relaxed">
                    {createResult.clarificationPrompt}
                  </div>
                )}

                {createResult.matching?.selected && (
                  <div className="pt-4 border-t border-[#E2E6ED] space-y-4">
                    <div>
                      <p className="text-[12px] text-[#64748B]">ช่างที่ระบบมอบหมายอัตโนมัติ</p>
                      <p className="text-[16px] font-semibold text-[#0F172A] mt-0.5">
                        {createResult.matching.selected.technician_name}
                      </p>
                      <p className="text-[13px] text-[#475569]">
                        {createResult.matching.selected.center_name}
                      </p>
                    </div>
                    <div className="flex items-baseline justify-between py-2 border-y border-[#E2E6ED]">
                      <span className="text-[13px] text-[#475569]">
                        คะแนนความเหมาะสม (Rule v{createResult.matching.rule_version})
                      </span>
                      <span className="text-[22px] font-mono font-semibold text-[#0F3557] tabular-nums">
                        {createResult.matching.selected.total_score}
                      </span>
                    </div>
                    <div className="space-y-2.5">
                      <ScoreBar label="Skill Fit" value={createResult.matching.selected.skill_score} />
                      <ScoreBar label="Area Fit" value={createResult.matching.selected.area_score} />
                      <ScoreBar label="Schedule Fit" value={createResult.matching.selected.schedule_score} />
                      <ScoreBar label="Workload Balance" value={createResult.matching.selected.workload_score} />
                      <ScoreBar
                        label="Service Performance"
                        value={createResult.matching.selected.service_performance_score}
                      />
                    </div>
                    <div>
                      <p className="text-[12px] text-[#64748B] mb-1">เหตุผลการจับคู่</p>
                      <ReasonSummary codes={createResult.matching.selected.reason_codes} />
                    </div>
                  </div>
                )}

                {!createResult.matching?.selected && createResult.matching && (
                  <div className="pt-4 border-t border-[#E2E6ED]">
                    <p className="text-[12px] text-[#64748B] mb-1">สาเหตุที่ยังไม่พบผู้ให้บริการ</p>
                    <ReasonSummary codes={createResult.matching.summary_reason_codes} />
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setTab('track');
                    lookupJob(createResult.jobId);
                  }}
                  className="w-full py-2.5 px-4 border border-[#0F3557] text-[#0F3557] hover:bg-[#F1F4F8] text-[13px] font-medium transition-colors"
                >
                  เปิดหน้าติดตามสถานะใบงานนี้
                </button>
              </div>
            ) : (
              <div className="bg-white border border-[#E2E6ED] p-6 space-y-4">
                <h3 className="text-[15px] font-semibold text-[#0F172A]">ขั้นตอนจับคู่อัตโนมัติ</h3>
                <ol className="space-y-3 text-[13px] text-[#475569] leading-relaxed">
                  <li className="pb-3 border-b border-[#F1F4F8]">
                    <span className="font-mono text-[#0F3557] font-medium mr-2 tabular-nums">01</span>
                    ตรวจสอบข้อมูลบังคับและจำแนกทักษะช่างจากประเภทอุปกรณ์และอาการเสีย
                  </li>
                  <li className="pb-3 border-b border-[#F1F4F8]">
                    <span className="font-mono text-[#0F3557] font-medium mr-2 tabular-nums">02</span>
                    คัดกรอง Hard Constraints 9 ข้อ (ศูนย์เปิดใช้งาน, พื้นที่, ทักษะ, ความจุ, ตารางว่าง)
                  </li>
                  <li className="pb-3 border-b border-[#F1F4F8]">
                    <span className="font-mono text-[#0F3557] font-medium mr-2 tabular-nums">03</span>
                    คำนวณคะแนนถ่วงน้ำหนัก (Skill 35%, Area 25%, Schedule 20%, Workload 10%, Quality 10%)
                  </li>
                  <li>
                    <span className="font-mono text-[#0F3557] font-medium mr-2 tabular-nums">04</span>
                    จองช่วงเวลาและมอบหมายช่างอันดับสูงสุดอัตโนมัติ (หากช่างปฏิเสธระบบจะลองรายถัดไปทันที)
                  </li>
                </ol>
              </div>
            )}

            <div className="bg-white border border-[#E2E6ED] p-5 space-y-2">
              <p className="text-[12px] font-medium text-[#64748B]">ใบงานตัวอย่างสำหรับทดสอบติดตามสถานะ</p>
              <div className="flex flex-wrap gap-2">
                {['JOB-000001', 'JOB-000002', 'JOB-000006', 'JOB-000007'].map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setTrackInput(id);
                      setTab('track');
                      lookupJob(id);
                    }}
                    className="px-2.5 py-1.5 font-mono text-[12px] text-[#0F3557] bg-[#F1F4F8] hover:bg-[#E2E6ED] transition-colors tabular-nums"
                  >
                    {id}
                  </button>
                ))}
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* TAB 2: PUBLIC MASKED TRACKING */}
      {tab === 'track' && (
        <div className="space-y-6">
          <div className="bg-white border border-[#E2E6ED] p-6">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                lookupJob(trackInput);
              }}
              className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-end"
            >
              <div className="flex-1">
                <label className="block text-[13px] font-medium text-[#334155] mb-1.5">
                  ค้นหาด้วยรหัสใบงาน (Job ID) — ซ่อนข้อมูลส่วนบุคคลตามนโยบาย PDPA
                </label>
                <div className="relative">
                  <Search className="w-4 h-4 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={trackInput}
                    onChange={(e) => setTrackInput(e.target.value)}
                    placeholder="เช่น JOB-000001"
                    className="w-full pl-9 pr-4 py-2.5 text-[14px] font-mono bg-white border border-[#CBD5E1] focus:border-[#0F3557] outline-none"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={trackLoading}
                className="px-6 py-2.5 bg-[#0F3557] hover:bg-[#0A2540] text-white text-[14px] font-medium whitespace-nowrap"
              >
                {trackLoading ? 'กำลังค้นหา...' : 'ค้นหาสถานะ'}
              </button>
            </form>
            <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px] text-[#64748B]">
              <span>รหัสตัวอย่าง:</span>
              {['JOB-000001', 'JOB-000002', 'JOB-000004', 'JOB-000006', 'JOB-000007'].map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setTrackInput(id);
                    lookupJob(id);
                  }}
                  className="font-mono text-[#0F3557] hover:underline tabular-nums"
                >
                  {id}
                </button>
              ))}
            </div>
          </div>

          {trackError && (
            <div className="p-4 bg-[#FEF2F2] border border-[#FECACA] text-[14px] text-[#991B1B]">
              {trackError}
            </div>
          )}

          {tracking && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              <div className="lg:col-span-7 bg-white border border-[#E2E6ED] p-6 space-y-6">
                <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-[#E2E6ED]">
                  <div>
                    <p className="text-[12px] font-mono text-[#64748B] tabular-nums">{tracking.job_id}</p>
                    <h2 className="text-[20px] font-semibold text-[#0F172A] mt-0.5">
                      {tracking.equipment_type_name}
                    </h2>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-[#475569]">
                      <span>{tracking.brand || '-'} {tracking.model || ''}</span>
                      <span aria-hidden="true">·</span>
                      <UrgencyText urgency={tracking.urgency} />
                    </div>
                  </div>
                  <div className="text-right">
                    <JobStatusText status={tracking.job_status} className="text-[15px]" />
                    <p className="text-[12px] text-[#64748B] mt-1 tabular-nums">
                      อัปเดตล่าสุด {formatThaiDateTime(tracking.updated_at)}
                    </p>
                  </div>
                </div>

                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4 text-[14px]">
                  <div>
                    <dt className="text-[12px] text-[#64748B]">อาการเสียที่แจ้ง</dt>
                    <dd className="text-[#0F172A] mt-0.5">{tracking.symptom_label}</dd>
                    <dd className="text-[13px] text-[#475569] mt-0.5">{tracking.symptom_detail}</dd>
                  </div>
                  <div>
                    <dt className="text-[12px] text-[#64748B]">พื้นที่ให้บริการ</dt>
                    <dd className="text-[#0F172A] mt-0.5">{tracking.area_name}</dd>
                  </div>
                  <div>
                    <dt className="text-[12px] text-[#64748B]">วันและเวลานัดหมาย</dt>
                    <dd className="text-[#0F172A] mt-0.5 tabular-nums">
                      {formatThaiDate(tracking.preferred_date)} · {TIME_SLOT_META[tracking.preferred_time_slot]?.label}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[12px] text-[#64748B]">ผู้ติดต่อ (ปิดบังข้อมูล PDPA)</dt>
                    <dd className="text-[#0F172A] mt-0.5 font-mono text-[13px]">
                      {tracking.masked_phone} · {tracking.masked_email}
                    </dd>
                  </div>
                </dl>

                {tracking.resolution_note && (
                  <div className="p-4 bg-[#F1F4F8] border border-[#E2E6ED]">
                    <p className="text-[12px] font-medium text-[#127475] mb-1">บันทึกผลการซ่อม</p>
                    <p className="text-[14px] text-[#0F172A]">{tracking.resolution_note}</p>
                  </div>
                )}

                {/* Inline Customer Action when NEED_CUSTOMER_INFO or WAITING_FOR_AVAILABILITY */}
                {['NEED_CUSTOMER_INFO', 'WAITING_FOR_AVAILABILITY'].includes(tracking.job_status) && (
                  <form
                    onSubmit={handleUpdateClarification}
                    className="pt-5 border-t border-[#E2E6ED] space-y-4"
                  >
                    <div>
                      <h3 className="text-[15px] font-semibold text-[#9A6A10]">
                        {tracking.job_status === 'NEED_CUSTOMER_INFO'
                          ? 'กรุณาให้ข้อมูลอาการเสียเพิ่มเติมเพื่อจับคู่ช่างใหม่'
                          : 'เลือกวัน/ช่วงเวลาใหม่เพื่อค้นหาช่างว่างอัตโนมัติ'}
                      </h3>
                    </div>
                    <div>
                      <label className="block text-[13px] font-medium text-[#334155] mb-1.5">
                        รายละเอียดอาการเสีย (อย่างน้อย 15 ตัวอักษร)
                      </label>
                      <textarea
                        rows={2}
                        value={clarifyText}
                        onChange={(e) => setClarifyText(e.target.value)}
                        className="w-full px-3.5 py-2 text-[14px] border border-[#CBD5E1] outline-none focus:border-[#0F3557]"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[13px] font-medium text-[#334155] mb-1.5">วันที่สะดวก</label>
                        <input
                          type="date"
                          value={clarifyDate}
                          onChange={(e) => setClarifyDate(e.target.value)}
                          className="w-full px-3.5 py-2 text-[14px] font-mono border border-[#CBD5E1] outline-none focus:border-[#0F3557]"
                        />
                      </div>
                      <div>
                        <label className="block text-[13px] font-medium text-[#334155] mb-1.5">ช่วงเวลา</label>
                        <select
                          value={clarifySlot}
                          onChange={(e) => setClarifySlot(e.target.value as TimeSlotCode)}
                          className="w-full px-3.5 py-2 text-[14px] border border-[#CBD5E1] outline-none focus:border-[#0F3557]"
                        >
                          {Object.values(TIME_SLOT_META).map((s) => (
                            <option key={s.code} value={s.code}>{s.label}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <button
                      type="submit"
                      disabled={clarifyBusy}
                      className="px-5 py-2 bg-[#0F3557] hover:bg-[#0A2540] text-white text-[13px] font-medium"
                    >
                      {clarifyBusy ? 'กำลังประมวลผลใหม่...' : 'บันทึกข้อมูลและจับคู่อัตโนมัติอีกครั้ง'}
                    </button>
                  </form>
                )}

                {/* Timeline */}
                <div className="pt-5 border-t border-[#E2E6ED]">
                  <h3 className="text-[14px] font-semibold text-[#0F172A] mb-3">ไทม์ไลน์เหตุการณ์</h3>
                  {tracking.timeline.length === 0 ? (
                    <p className="text-[13px] text-[#64748B]">ยังไม่มีประวัติเพิ่มเติม</p>
                  ) : (
                    <ul className="space-y-2.5">
                      {tracking.timeline.map((ev, i) => (
                        <li
                          key={`${ev.event_type}-${ev.event_time}-${i}`}
                          className="flex items-start justify-between gap-4 text-[13px] pb-2.5 border-b border-[#F1F4F8] last:border-0"
                        >
                          <span className="text-[#0F172A]">
                            {EVENT_THAI[ev.event_type] ?? ev.event_type}
                          </span>
                          <span className="text-[#64748B] font-mono text-[12px] whitespace-nowrap tabular-nums">
                            {formatThaiDateTime(ev.event_time)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              <div className="lg:col-span-5 bg-white border border-[#E2E6ED] p-6 space-y-5">
                <h3 className="text-[15px] font-semibold text-[#0F172A]">ผลการจับคู่และมอบหมายช่าง</h3>
                {tracking.assignment ? (
                  <div className="space-y-4">
                    <div>
                      <p className="text-[12px] text-[#64748B]">ผู้รับผิดชอบที่ได้รับมอบหมาย</p>
                      <p className="text-[17px] font-semibold text-[#0F172A] mt-0.5">
                        {tracking.assignment.technician_name}
                      </p>
                      <p className="text-[13px] text-[#475569]">{tracking.assignment.center_name}</p>
                      <p className="text-[12px] font-mono text-[#64748B] mt-1 tabular-nums">
                        {tracking.assignment.assignment_id} · Rule v{tracking.assignment.rule_version}
                      </p>
                    </div>
                    <div className="flex items-baseline justify-between py-2 border-y border-[#E2E6ED]">
                      <span className="text-[13px] text-[#475569]">คะแนนรวมการจับคู่</span>
                      <span className="text-[22px] font-mono font-semibold text-[#0F3557] tabular-nums">
                        {tracking.assignment.match_score}
                      </span>
                    </div>
                    <div className="space-y-2.5">
                      <ScoreBar label="Skill Fit" value={tracking.assignment.skill_score} weight={35} />
                      <ScoreBar label="Area Fit" value={tracking.assignment.area_score} weight={25} />
                      <ScoreBar label="Schedule Fit" value={tracking.assignment.schedule_score} weight={20} />
                      <ScoreBar label="Workload Balance" value={tracking.assignment.workload_score} weight={10} />
                      <ScoreBar label="Service Performance" value={tracking.assignment.service_performance_score} weight={10} />
                    </div>
                    <div className="pt-2">
                      <p className="text-[12px] text-[#64748B] mb-1">เหตุผลประกอบการเลือกช่าง</p>
                      <ReasonSummary codes={tracking.assignment.reason_codes} />
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <p className="text-[14px] text-[#475569]">ยังไม่มีรายการมอบหมายช่างที่ใช้งานอยู่</p>
                    <div>
                      <p className="text-[12px] text-[#64748B] mb-1">สาเหตุ</p>
                      <ReasonSummary codes={tracking.reason_codes} />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: MY JOBS (Authenticated Customer) */}
      {tab === 'my-jobs' && user?.role === 'CUSTOMER' && (
        <div className="bg-white border border-[#E2E6ED]">
          <div className="px-6 py-4 border-b border-[#E2E6ED]">
            <h2 className="text-[16px] font-semibold text-[#0F172A]">รายการแจ้งซ่อมของฉัน</h2>
          </div>
          {myJobsLoading ? (
            <div className="p-6 text-[14px] text-[#64748B]">กำลังโหลดรายการ...</div>
          ) : myJobs.length === 0 ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-[14px] text-[#475569]">ยังไม่มีรายการแจ้งซ่อมในบัญชีนี้</p>
              <button
                type="button"
                onClick={() => setTab('intake')}
                className="px-4 py-2 bg-[#0F3557] text-white text-[13px] font-medium"
              >
                แจ้งซ่อมรายการแรก
              </button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#E2E6ED] text-[12px] font-medium text-[#64748B]">
                    <th className="py-3 px-6">รหัสใบงาน</th>
                    <th className="py-3 px-4">อุปกรณ์ / อาการ</th>
                    <th className="py-3 px-4">พื้นที่</th>
                    <th className="py-3 px-4">ช่างที่มอบหมาย</th>
                    <th className="py-3 px-4">สถานะ</th>
                    <th className="py-3 px-6 text-right">ตรวจสอบ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F4F8] text-[13px]">
                  {myJobs.map((j) => (
                    <tr key={j.job_id} className="hover:bg-[#F7F8FA]">
                      <td className="py-3 px-6 font-mono tabular-nums text-[#0F3557]">{j.job_id}</td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-[#0F172A]">{j.equipment_type_name}</div>
                        <div className="text-[12px] text-[#64748B]">{j.symptom_label}</div>
                      </td>
                      <td className="py-3 px-4 text-[#475569]">{j.area_name}</td>
                      <td className="py-3 px-4 text-[#475569]">
                        {j.active_assignment ? j.active_assignment.technician_name : '-'}
                      </td>
                      <td className="py-3 px-4"><JobStatusText status={j.job_status} /></td>
                      <td className="py-3 px-6 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setTrackInput(j.job_id);
                            setTab('track');
                            lookupJob(j.job_id);
                          }}
                          className="text-[#0F3557] hover:underline font-medium"
                        >
                          ดูรายละเอียด
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
