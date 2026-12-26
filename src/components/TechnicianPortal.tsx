import { useCallback, useEffect, useState } from 'react';
import { CalendarClock, Check, Play, X } from 'lucide-react';
import {
  DECLINE_REASON_OPTIONS,
  TIME_SLOT_META,
} from '../shared/srs';
import type {
  JobStatus,
  TechnicianScheduleRecord,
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
  UrgencyText,
} from './ui/StatusText';

interface AssignmentItem {
  assignment_id: string;
  job_id: string;
  center_name: string;
  technician_id: string;
  technician_name: string;
  match_score: number;
  booked_date: string;
  booked_slot_code: TimeSlotCode;
  assignment_status: 'ASSIGNED' | 'ACCEPTED' | 'DECLINED' | 'RELEASED' | 'COMPLETED';
  reason_codes: string[];
  rule_version: string;
  response_due_at?: string;
  decline_reason_code?: string;
  retry_count: number;
  job: {
    job_id: string;
    job_status: JobStatus;
    urgency: Urgency;
    equipment_type_name: string;
    brand?: string;
    model?: string;
    symptom_label: string;
    symptom_detail: string;
    area_name: string;
    address_detail: string;
    customer_name: string;
    customer_phone: string;
    resolution_note?: string;
  } | null;
}

interface CenterOverviewResponse {
  center: { center_id: string; center_name: string; address: string; contact_phone: string };
  technicians: {
    technician_id: string;
    technician_name: string;
    status: string;
    max_active_jobs: number;
    active_jobs: number;
    service_quality_score: number;
  }[];
  schedules: TechnicianScheduleRecord[];
  areas: { service_area_id: string; area_name: string; active: boolean }[];
}

export function TechnicianPortal({ user }: { user: AuthUser }) {
  const [tab, setTab] = useState<'assignments' | 'schedule'>('assignments');
  const [assignments, setAssignments] = useState<AssignmentItem[]>([]);
  const [centerOverview, setCenterOverview] = useState<CenterOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [imgFailed, setImgFailed] = useState(false);

  // Decline dialog state
  const [declineTarget, setDeclineTarget] = useState<AssignmentItem | null>(null);
  const [declineCode, setDeclineCode] = useState(DECLINE_REASON_OPTIONS[0].code);
  const [declineNote, setDeclineNote] = useState('');

  // Complete dialog state
  const [completeTarget, setCompleteTarget] = useState<AssignmentItem | null>(null);
  const [resolutionNote, setResolutionNote] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const asnRes = await apiRequest<{ items: AssignmentItem[] }>('/api/v1/technician/assignments');
      setAssignments(asnRes.items);
      if (user.role === 'SERVICE_CENTER' || user.role === 'ADMIN') {
        const ctr = await apiRequest<CenterOverviewResponse>('/api/v1/center/overview');
        setCenterOverview(ctr);
      } else {
        setCenterOverview(null);
      }
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  async function handleAccept(asn: AssignmentItem) {
    setBusyId(asn.assignment_id);
    setBanner(null);
    try {
      await apiRequest(`/api/v1/technician/assignments/${asn.assignment_id}/accept`, {
        method: 'POST',
      });
      setBanner({ type: 'ok', text: `ตอบรับงาน ${asn.job_id} เรียบร้อยแล้ว` });
      await loadData();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeclineConfirm() {
    if (!declineTarget) return;
    setBusyId(declineTarget.assignment_id);
    setBanner(null);
    try {
      const res = await apiRequest<{
        nextJobStatus: JobStatus;
        evaluation: { selected_technician_name: string | null };
      }>(`/api/v1/technician/assignments/${declineTarget.assignment_id}/decline`, {
        method: 'POST',
        body: JSON.stringify({ reasonCode: declineCode, note: declineNote }),
      });
      const msg = res.evaluation.selected_technician_name
        ? `ปฏิเสธงาน ${declineTarget.job_id} แล้ว — ระบบ Auto Retry มอบหมายให้ ${res.evaluation.selected_technician_name} อัตโนมัติ`
        : `ปฏิเสธงาน ${declineTarget.job_id} แล้ว — สถานะเปลี่ยนเป็น ${res.nextJobStatus} (ไม่พบช่างสำรองที่ผ่านเกณฑ์)`;
      setBanner({ type: 'ok', text: msg });
      setDeclineTarget(null);
      setDeclineNote('');
      await loadData();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  }

  async function handleStartWork(asn: AssignmentItem) {
    setBusyId(asn.assignment_id);
    setBanner(null);
    try {
      await apiRequest(`/api/v1/technician/assignments/${asn.assignment_id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'IN_PROGRESS' }),
      });
      setBanner({ type: 'ok', text: `เริ่มดำเนินการหน้างาน ${asn.job_id} แล้ว` });
      await loadData();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  }

  async function handleCompleteConfirm() {
    if (!completeTarget) return;
    setBusyId(completeTarget.assignment_id);
    setBanner(null);
    try {
      await apiRequest(`/api/v1/technician/assignments/${completeTarget.assignment_id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'COMPLETED', resolutionNote }),
      });
      setBanner({ type: 'ok', text: `ปิดงาน ${completeTarget.job_id} เรียบร้อยแล้ว` });
      setCompleteTarget(null);
      setResolutionNote('');
      await loadData();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  }

  async function toggleScheduleSlot(sc: TechnicianScheduleRecord) {
    const nextStatus = sc.availability_status === 'AVAILABLE' ? 'BLOCKED' : 'AVAILABLE';
    try {
      const res = await apiRequest<{ recheck: { checked: number; matched: number } }>(
        `/api/v1/center/schedules/${sc.schedule_id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ availability_status: nextStatus }),
        },
      );
      setBanner({
        type: 'ok',
        text:
          res.recheck.matched > 0
            ? `อัปเดตตารางเวลาแล้ว และจับคู่งานค้างได้ใหม่ ${res.recheck.matched} งาน`
            : 'อัปเดตตารางเวลาเรียบร้อยแล้ว',
      });
      await loadData();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  }

  const uniqueDates = Array.from(
    new Set((centerOverview?.schedules ?? []).map((s) => s.work_date)),
  ).sort();

  return (
    <div className="space-y-6">
      <div className="bg-white border border-[#E2E6ED] grid grid-cols-1 lg:grid-cols-12 items-stretch overflow-hidden">
        <div className="lg:col-span-8 p-6 flex flex-col justify-between">
          <div>
            <p className="text-[12px] font-medium text-[#0F3557] mb-1">
              พอร์ทัลช่างออนไซต์และศูนย์บริการ
            </p>
            <h1 className="text-[24px] font-semibold text-[#0F172A] tracking-tight">
              {user.display_name}
            </h1>
            <p className="text-[14px] text-[#475569] mt-1.5 max-w-xl">
              ตอบรับหรือปฏิเสธงานที่ระบบมอบหมาย (พร้อม Reason Code เพื่อทำ Auto Retry อัตโนมัติ)
              อัปเดตสถานะการซ่อม และบริหารตารางเวลาว่างของทีมช่าง
            </p>
          </div>
          <div className="mt-5 pt-4 border-t border-[#E2E6ED] flex items-center gap-2">
            <div className="inline-flex items-center gap-1 p-1 bg-[#F1F4F8]">
              <button
                type="button"
                onClick={() => setTab('assignments')}
                className={`px-4 py-1.5 text-[13px] font-medium whitespace-nowrap ${
                  tab === 'assignments'
                    ? 'bg-white text-[#0F172A] border border-[#E2E6ED]'
                    : 'text-[#475569] hover:text-[#0F172A]'
                }`}
              >
                งานที่ได้รับมอบหมาย ({assignments.length})
              </button>
              {(user.role === 'SERVICE_CENTER' || user.role === 'ADMIN') && (
                <button
                  type="button"
                  onClick={() => setTab('schedule')}
                  className={`px-4 py-1.5 text-[13px] font-medium whitespace-nowrap ${
                    tab === 'schedule'
                      ? 'bg-white text-[#0F172A] border border-[#E2E6ED]'
                      : 'text-[#475569] hover:text-[#0F172A]'
                  }`}
                >
                  ตารางเวลาช่างในศูนย์
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="lg:col-span-4 relative min-h-[160px] bg-[#E2E6ED]">
          {!imgFailed ? (
            <img
              src="/src/assets/images/service_center_bench_1798260899448.jpg"
              alt="โต๊ะปฏิบัติการศูนย์บริการซ่อมอุปกรณ์ไอที"
              referrerPolicy="no-referrer"
              onError={() => setImgFailed(true)}
              className="w-full h-full object-cover lg:absolute lg:inset-0"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center bg-[#0F3557] text-white">
              <CalendarClock className="w-7 h-7" />
            </div>
          )}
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

      {tab === 'assignments' && (
        <div className="space-y-4">
          {loading ? (
            <div className="bg-white border border-[#E2E6ED] p-8 text-[14px] text-[#64748B]">
              กำลังโหลดงานที่ได้รับมอบหมาย...
            </div>
          ) : assignments.length === 0 ? (
            <div className="bg-white border border-[#E2E6ED] p-8 text-[14px] text-[#64748B]">
              ยังไม่มีรายการงานมอบหมายในขอบเขตของคุณ
            </div>
          ) : (
            assignments.map((asn) => (
              <div key={asn.assignment_id} className="bg-white border border-[#E2E6ED] p-6">
                <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4 pb-4 border-b border-[#E2E6ED]">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-[12px] text-[#64748B] font-mono tabular-nums">
                      <span className="text-[#0F3557] font-medium">{asn.job_id}</span>
                      <span aria-hidden="true">·</span>
                      <span>{asn.assignment_id}</span>
                      <span aria-hidden="true">·</span>
                      <span>คะแนนจับคู่ {asn.match_score}</span>
                      <span aria-hidden="true">·</span>
                      <span>Rule v{asn.rule_version}</span>
                      {asn.retry_count > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[#9A6A10]">Retry #{asn.retry_count}</span>
                        </>
                      )}
                    </div>
                    <h3 className="text-[17px] font-semibold text-[#0F172A]">
                      {asn.job?.equipment_type_name ?? asn.job_id} — {asn.job?.symptom_label}
                    </h3>
                    <div className="text-[13px] text-[#475569] flex flex-wrap items-center gap-2">
                      <span>ช่าง: {asn.technician_name}</span>
                      <span aria-hidden="true">·</span>
                      <span>{asn.center_name}</span>
                      {asn.job && (
                        <>
                          <span aria-hidden="true">·</span>
                          <UrgencyText urgency={asn.job.urgency} />
                        </>
                      )}
                    </div>
                  </div>
                  <div className="lg:text-right space-y-1">
                    {asn.job && <JobStatusText status={asn.job.job_status} className="text-[14px]" />}
                    <p className="text-[12px] text-[#64748B] tabular-nums">
                      นัดหมาย {formatThaiDate(asn.booked_date)} · {TIME_SLOT_META[asn.booked_slot_code]?.label}
                    </p>
                    {asn.assignment_status === 'ASSIGNED' && asn.response_due_at && (
                      <p className="text-[12px] text-[#9A6A10] tabular-nums">
                        กำหนดตอบรับภายใน {formatThaiDateTime(asn.response_due_at)}
                      </p>
                    )}
                  </div>
                </div>

                {asn.job && (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4 py-4 text-[13px]">
                    <div>
                      <p className="text-[12px] text-[#64748B]">อาการเสียที่แจ้ง</p>
                      <p className="text-[#0F172A] mt-0.5">{asn.job.symptom_detail}</p>
                    </div>
                    <div>
                      <p className="text-[12px] text-[#64748B]">สถานที่หน้างาน</p>
                      <p className="text-[#0F172A] mt-0.5">{asn.job.area_name}</p>
                      <p className="text-[#475569]">{asn.job.address_detail}</p>
                    </div>
                    <div>
                      <p className="text-[12px] text-[#64748B]">ข้อมูลลูกค้า</p>
                      <p className="text-[#0F172A] mt-0.5">{asn.job.customer_name}</p>
                      <p className="text-[#475569] font-mono text-[12px]">{asn.job.customer_phone}</p>
                    </div>
                  </div>
                )}

                <div className="pt-3 border-t border-[#F1F4F8] flex flex-wrap items-center justify-between gap-4">
                  <ReasonSummary codes={asn.reason_codes} />

                  <div className="flex flex-wrap items-center gap-2">
                    {asn.assignment_status === 'ASSIGNED' && user.role !== 'SERVICE_CENTER' && (
                      <>
                        <button
                          type="button"
                          disabled={busyId === asn.assignment_id}
                          onClick={() => handleAccept(asn)}
                          className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#127475] hover:bg-[#0E5C5D] text-white text-[13px] font-medium whitespace-nowrap"
                        >
                          <Check className="w-4 h-4" />
                          <span>ตอบรับงาน</span>
                        </button>
                        <button
                          type="button"
                          disabled={busyId === asn.assignment_id}
                          onClick={() => {
                            setDeclineTarget(asn);
                            setDeclineCode(DECLINE_REASON_OPTIONS[0].code);
                          }}
                          className="inline-flex items-center gap-1.5 px-4 py-2 border border-[#B91C1C] text-[#B91C1C] hover:bg-[#FEF2F2] text-[13px] font-medium whitespace-nowrap"
                        >
                          <X className="w-4 h-4" />
                          <span>ปฏิเสธและส่ง Auto Retry</span>
                        </button>
                      </>
                    )}
                    {asn.assignment_status === 'ACCEPTED' && asn.job?.job_status === 'ACCEPTED' && user.role !== 'SERVICE_CENTER' && (
                      <button
                        type="button"
                        disabled={busyId === asn.assignment_id}
                        onClick={() => handleStartWork(asn)}
                        className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#0F3557] hover:bg-[#0A2540] text-white text-[13px] font-medium whitespace-nowrap"
                      >
                        <Play className="w-4 h-4" />
                        <span>เริ่มดำเนินงานหน้างาน</span>
                      </button>
                    )}
                    {asn.assignment_status === 'ACCEPTED' && asn.job?.job_status === 'IN_PROGRESS' && user.role !== 'SERVICE_CENTER' && (
                      <button
                        type="button"
                        disabled={busyId === asn.assignment_id}
                        onClick={() => {
                          setCompleteTarget(asn);
                          setResolutionNote('');
                        }}
                        className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#127475] hover:bg-[#0E5C5D] text-white text-[13px] font-medium whitespace-nowrap"
                      >
                        <Check className="w-4 h-4" />
                        <span>บันทึกผลซ่อมและปิดงาน</span>
                      </button>
                    )}
                    {asn.assignment_status === 'DECLINED' && (
                      <span className="text-[12px] text-[#B91C1C]">
                        ปฏิเสธแล้ว ({asn.decline_reason_code ?? '-'})
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'schedule' && centerOverview && (
        <div className="bg-white border border-[#E2E6ED] p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-[#E2E6ED]">
            <div>
              <h2 className="text-[17px] font-semibold text-[#0F172A]">{centerOverview.center.center_name}</h2>
              <p className="text-[13px] text-[#475569] mt-0.5">{centerOverview.center.address}</p>
            </div>
            <p className="text-[12px] text-[#64748B]">
              คลิกที่ช่วงเวลาเพื่อเปิด/ปิดรับงาน — ระบบจะตรวจสอบงานค้างอัตโนมัติทันที
            </p>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-[13px]">
              <thead>
                <tr className="border-b border-[#E2E6ED] text-[12px] font-medium text-[#64748B]">
                  <th className="py-3 pr-4">ช่าง / ภาระงาน</th>
                  {uniqueDates.map((d) => (
                    <th key={d} className="py-3 px-3 whitespace-nowrap">{formatThaiDate(d)}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1F4F8]">
                {centerOverview.technicians.map((tech) => (
                  <tr key={tech.technician_id}>
                    <td className="py-3 pr-4 align-top">
                      <div className="font-medium text-[#0F172A]">{tech.technician_name}</div>
                      <div className="text-[12px] font-mono text-[#64748B] tabular-nums">
                        {tech.technician_id} · งาน {tech.active_jobs}/{tech.max_active_jobs}
                      </div>
                    </td>
                    {uniqueDates.map((d) => {
                      const daySlots = centerOverview.schedules.filter(
                        (s) => s.technician_id === tech.technician_id && s.work_date === d,
                      );
                      return (
                        <td key={d} className="py-3 px-3 align-top">
                          <div className="space-y-1.5">
                            {daySlots.map((sc) => {
                              const isAvail = sc.availability_status === 'AVAILABLE';
                              const isFull = sc.availability_status === 'FULL';
                              return (
                                <button
                                  key={sc.schedule_id}
                                  type="button"
                                  disabled={isFull}
                                  onClick={() => toggleScheduleSlot(sc)}
                                  className={`w-full text-left px-2.5 py-1.5 border text-[12px] font-mono tabular-nums transition-colors ${
                                    isFull
                                      ? 'bg-[#F1F4F8] border-[#CBD5E1] text-[#64748B] cursor-not-allowed'
                                      : isAvail
                                        ? 'bg-white border-[#CBD5E1] text-[#127475] hover:border-[#0F3557]'
                                        : 'bg-[#FEF2F2] border-[#FECACA] text-[#B91C1C]'
                                  }`}
                                >
                                  {sc.slot_start}–{sc.slot_end} ({sc.booked_count}/{sc.capacity})
                                  <span className="block font-sans text-[11px]">
                                    {isFull ? 'เต็ม' : isAvail ? 'ว่าง (คลิกปิด)' : 'ปิดรับ (คลิกเปิด)'}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Decline Modal */}
      {declineTarget && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white border border-[#E2E6ED] max-w-md w-full p-6 space-y-4">
            <h3 className="text-[17px] font-semibold text-[#0F172A]">
              ปฏิเสธงาน {declineTarget.job_id}
            </h3>
            <p className="text-[13px] text-[#475569]">
              เมื่อปฏิเสธงาน ระบบจะคืน Slot ตารางเวลาและทำการ Auto Retry ค้นหาช่างอันดับถัดไปโดยอัตโนมัติ
            </p>
            <div>
              <label className="block text-[13px] font-medium text-[#334155] mb-1.5">เหตุผลการปฏิเสธ *</label>
              <select
                value={declineCode}
                onChange={(e) => setDeclineCode(e.target.value)}
                className="w-full px-3.5 py-2.5 text-[14px] border border-[#CBD5E1] outline-none"
              >
                {DECLINE_REASON_OPTIONS.map((o) => (
                  <option key={o.code} value={o.code}>{o.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[#334155] mb-1.5">หมายเหตุเพิ่มเติม</label>
              <textarea
                rows={2}
                value={declineNote}
                onChange={(e) => setDeclineNote(e.target.value)}
                className="w-full px-3.5 py-2 text-[14px] border border-[#CBD5E1] outline-none"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeclineTarget(null)}
                className="px-4 py-2 border border-[#CBD5E1] text-[13px] text-[#475569]"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                disabled={busyId === declineTarget.assignment_id}
                onClick={handleDeclineConfirm}
                className="px-4 py-2 bg-[#B91C1C] text-white text-[13px] font-medium"
              >
                ยืนยันปฏิเสธและส่ง Auto Retry
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Complete Modal */}
      {completeTarget && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white border border-[#E2E6ED] max-w-md w-full p-6 space-y-4">
            <h3 className="text-[17px] font-semibold text-[#0F172A]">
              บันทึกผลการซ่อมและปิดงาน {completeTarget.job_id}
            </h3>
            <div>
              <label className="block text-[13px] font-medium text-[#334155] mb-1.5">
                สรุปการแก้ไข / อะไหล่ที่เปลี่ยน *
              </label>
              <textarea
                rows={3}
                value={resolutionNote}
                onChange={(e) => setResolutionNote(e.target.value)}
                placeholder="เช่น เปลี่ยนอะไหล่และทดสอบการทำงานครบถ้วน"
                className="w-full px-3.5 py-2 text-[14px] border border-[#CBD5E1] outline-none"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setCompleteTarget(null)}
                className="px-4 py-2 border border-[#CBD5E1] text-[13px] text-[#475569]"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                disabled={busyId === completeTarget.assignment_id || resolutionNote.trim().length < 3}
                onClick={handleCompleteConfirm}
                className="px-4 py-2 bg-[#127475] disabled:opacity-50 text-white text-[13px] font-medium"
              >
                ยืนยันปิดงาน
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
