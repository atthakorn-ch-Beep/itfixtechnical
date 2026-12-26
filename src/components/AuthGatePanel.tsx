import { useState } from 'react';
import type { FormEvent } from 'react';
import { LockKeyhole, ShieldCheck, UserPlus } from 'lucide-react';
import { apiRequest, setAuthToken } from '../lib/api';
import type { AuthStatusResponse, AuthUser } from '../lib/api';

interface AuthGatePanelProps {
  title: string;
  description: string;
  authStatus: AuthStatusResponse | null;
  defaultMode?: 'login' | 'setup' | 'register';
  onAuthenticated: (user: AuthUser) => void;
  onStatusRefresh: () => void;
}

export function AuthGatePanel({
  title,
  description,
  authStatus,
  defaultMode,
  onAuthenticated,
  onStatusRefresh,
}: AuthGatePanelProps) {
  const initialMode =
    defaultMode ?? (authStatus?.setupRequired ? 'setup' : 'login');
  const [mode, setMode] = useState<'login' | 'setup' | 'register'>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [phone, setPhone] = useState('');
  const [customerType, setCustomerType] = useState<'INDIVIDUAL' | 'COMPANY'>('COMPANY');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const effectiveMode =
    mode === 'setup' && !authStatus?.setupRequired ? 'login' : mode;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      if (effectiveMode === 'setup') {
        const res = await apiRequest<{ token: string; user: AuthUser }>('/api/v1/auth/setup-admin', {
          method: 'POST',
          body: JSON.stringify({ email, displayName, password }),
        });
        setAuthToken(res.token);
        onStatusRefresh();
        onAuthenticated(res.user);
      } else if (effectiveMode === 'register') {
        const res = await apiRequest<{ token: string; user: AuthUser }>('/api/v1/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            email,
            password,
            customerName: displayName,
            customerType,
            phone,
          }),
        });
        setAuthToken(res.token);
        onAuthenticated(res.user);
      } else {
        const res = await apiRequest<{ token: string; user: AuthUser }>('/api/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        });
        setAuthToken(res.token);
        onAuthenticated(res.user);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="max-w-lg mx-auto py-8">
      <div className="bg-white border border-[#E2E6ED] p-8">
        <div className="mb-6">
          <p className="text-[12px] font-medium text-[#0F3557] mb-1">การยืนยันตัวตนและสิทธิ์การใช้งาน</p>
          <h2 className="text-[22px] font-semibold text-[#0F172A] tracking-tight">{title}</h2>
          <p className="text-[14px] text-[#475569] mt-1.5 leading-relaxed">{description}</p>
        </div>

        {/* Mode Switcher */}
        <div className="flex items-center gap-1 p-1 bg-[#F1F4F8] mb-6">
          {authStatus?.setupRequired && (
            <button
              type="button"
              onClick={() => {
                setMode('setup');
                setError('');
              }}
              className={`flex-1 py-2 px-3 text-[13px] font-medium transition-colors whitespace-nowrap ${
                effectiveMode === 'setup'
                  ? 'bg-white text-[#0F172A] border border-[#E2E6ED]'
                  : 'text-[#475569] hover:text-[#0F172A]'
              }`}
            >
              ตั้งค่า Admin ครั้งแรก
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setError('');
            }}
            className={`flex-1 py-2 px-3 text-[13px] font-medium transition-colors whitespace-nowrap ${
              effectiveMode === 'login'
                ? 'bg-white text-[#0F172A] border border-[#E2E6ED]'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            เข้าสู่ระบบ
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setError('');
            }}
            className={`flex-1 py-2 px-3 text-[13px] font-medium transition-colors whitespace-nowrap ${
              effectiveMode === 'register'
                ? 'bg-white text-[#0F172A] border border-[#E2E6ED]'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            สมัครบัญชีลูกค้า
          </button>
        </div>

        {effectiveMode === 'setup' && (
          <div className="mb-5 p-3.5 bg-[#F1F4F8] border border-[#E2E6ED] text-[13px] text-[#334155] leading-relaxed">
            ยังไม่มีการตั้งค่ารหัสผ่านผู้ดูแลระบบในเซิร์ฟเวอร์นี้ กรุณากำหนดอีเมลและรหัสผ่าน Admin ครั้งแรก
            เพื่อปลดล็อกพอร์ทัลผู้ดูแลระบบและสลับมุมมองทดสอบสิทธิ์ช่าง/ศูนย์บริการได้ทันที
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {(effectiveMode === 'setup' || effectiveMode === 'register') && (
            <div>
              <label className="block text-[13px] font-medium text-[#334155] mb-1.5">
                {effectiveMode === 'setup' ? 'ชื่อผู้ดูแลระบบ' : 'ชื่อ-นามสกุล หรือชื่อบริษัท'}
              </label>
              <input
                type="text"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={effectiveMode === 'setup' ? 'เช่น ผู้ดูแลระบบหลัก' : 'เช่น บริษัท เอบีซี จำกัด'}
                className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] text-[#0F172A] focus:border-[#0F3557] outline-none"
              />
            </div>
          )}

          {effectiveMode === 'register' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-[13px] font-medium text-[#334155] mb-1.5">ประเภทลูกค้า</label>
                <select
                  value={customerType}
                  onChange={(e) => setCustomerType(e.target.value as 'INDIVIDUAL' | 'COMPANY')}
                  className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] text-[#0F172A] focus:border-[#0F3557] outline-none"
                >
                  <option value="COMPANY">นิติบุคคล / บริษัท</option>
                  <option value="INDIVIDUAL">บุคคลธรรมดา</option>
                </select>
              </div>
              <div>
                <label className="block text-[13px] font-medium text-[#334155] mb-1.5">เบอร์โทรศัพท์</label>
                <input
                  type="tel"
                  required
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="081-234-5678"
                  className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] text-[#0F172A] focus:border-[#0F3557] outline-none"
                />
              </div>
            </div>
          )}

          <div>
            <label className="block text-[13px] font-medium text-[#334155] mb-1.5">อีเมล</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@company.co.th"
              className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] text-[#0F172A] focus:border-[#0F3557] outline-none"
            />
          </div>

          <div>
            <label className="block text-[13px] font-medium text-[#334155] mb-1.5">
              รหัสผ่าน
              {effectiveMode !== 'login' && (
                <span className="text-[#64748B] font-normal ml-1">(อย่างน้อย 8 ตัวอักษร)</span>
              )}
            </label>
            <input
              type="password"
              required
              minLength={effectiveMode === 'login' ? 1 : 8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="w-full px-3.5 py-2.5 text-[14px] bg-white border border-[#CBD5E1] text-[#0F172A] focus:border-[#0F3557] outline-none"
            />
          </div>

          {error && (
            <div className="p-3 bg-[#FEF2F2] border border-[#FECACA] text-[13px] text-[#991B1B]">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#0F3557] hover:bg-[#0A2540] disabled:opacity-60 text-white text-[14px] font-medium transition-colors"
          >
            {effectiveMode === 'setup' && <ShieldCheck className="w-4 h-4" />}
            {effectiveMode === 'login' && <LockKeyhole className="w-4 h-4" />}
            {effectiveMode === 'register' && <UserPlus className="w-4 h-4" />}
            <span>
              {submitting
                ? 'กำลังดำเนินการ...'
                : effectiveMode === 'setup'
                  ? 'ยืนยันตั้งค่าบัญชีผู้ดูแลระบบ'
                  : effectiveMode === 'register'
                    ? 'สร้างบัญชีลูกค้า'
                    : 'เข้าสู่ระบบ'}
            </span>
          </button>
        </form>
      </div>
    </div>
  );
}
