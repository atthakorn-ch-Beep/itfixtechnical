import {
  JOB_STATUS_LABEL,
  JOB_STATUS_TONE,
  REASON_CODE_LABEL,
  URGENCY_LABEL,
} from '../../shared/srs';
import type { JobStatus, Urgency } from '../../shared/srs';

const TONE_CLASS: Record<'navy' | 'teal' | 'amber' | 'crimson' | 'slate', string> = {
  navy: 'text-[#0F3557]',
  teal: 'text-[#127475]',
  amber: 'text-[#9A6A10]',
  crimson: 'text-[#B91C1C]',
  slate: 'text-[#475569]',
};

/**
 * Unboxed typographic status label (zero-pill discipline, always paired with explicit Thai text).
 */
export function JobStatusText({ status, className = '' }: { status: JobStatus; className?: string }) {
  const tone = JOB_STATUS_TONE[status] ?? 'slate';
  return (
    <span className={`font-medium ${TONE_CLASS[tone]} ${className}`}>
      {JOB_STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function UrgencyText({ urgency }: { urgency: Urgency }) {
  const cls =
    urgency === 'CRITICAL'
      ? 'text-[#B91C1C] font-semibold'
      : urgency === 'URGENT'
        ? 'text-[#9A6A10] font-medium'
        : 'text-[#475569]';
  return <span className={cls}>{URGENCY_LABEL[urgency] ?? urgency}</span>;
}

export function ReasonSummary({ codes }: { codes?: string[] }) {
  if (!codes || codes.length === 0) return <span className="text-[#64748B]">-</span>;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[#475569]">
      {codes.map((code, idx) => (
        <span key={`${code}-${idx}`} className="inline-flex items-center gap-2">
          {idx > 0 && <span aria-hidden="true" className="text-[#CBD5E1]">·</span>}
          <span>{REASON_CODE_LABEL[code] ?? code}</span>
        </span>
      ))}
    </div>
  );
}

export function formatThaiDateTime(iso?: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('th-TH', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatThaiDate(dateStr?: string): string {
  if (!dateStr) return '-';
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('th-TH', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function ScoreBar({
  label,
  value,
  weight,
}: {
  label: string;
  value: number;
  weight?: number;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[13px]">
        <span className="text-[#475569]">
          {label}
          {weight !== undefined ? (
            <span className="text-[#64748B] ml-1 tabular-nums">({weight}%)</span>
          ) : null}
        </span>
        <span className="font-mono tabular-nums font-medium text-[#0F172A]">{value}</span>
      </div>
      <div className="h-1.5 w-full bg-[#E2E6ED] overflow-hidden">
        <div
          className="h-full bg-[#0F3557] transition-all duration-200"
          style={{ width: `${Math.max(0, Math.min(100, value))}%` }}
        />
      </div>
    </div>
  );
}
