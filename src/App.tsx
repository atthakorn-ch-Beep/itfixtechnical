/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import {
  ClipboardList,
  LayoutDashboard,
  LogOut,
  Menu,
  Shield,
  Wrench,
  X,
} from 'lucide-react';
import { ROLE_LABEL } from './shared/srs';
import type { UserRole } from './shared/srs';
import { apiRequest, setAuthToken } from './lib/api';
import type { AuthStatusResponse, AuthUser } from './lib/api';
import { AuthGatePanel } from './components/AuthGatePanel';
import { CustomerPortal } from './components/CustomerPortal';

const TechnicianPortal = lazy(() =>
  import('./components/TechnicianPortal').then((m) => ({ default: m.TechnicianPortal })),
);
const AdminPortal = lazy(() =>
  import('./components/AdminPortal').then((m) => ({ default: m.AdminPortal })),
);

type WorkspaceKey = 'customer' | 'technician' | 'admin';

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceKey>('customer');
  const [customerSubTab, setCustomerSubTab] = useState<'intake' | 'track' | 'my-jobs'>('intake');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);

  const fetchAuthStatus = useCallback(async () => {
    try {
      const st = await apiRequest<AuthStatusResponse>('/api/v1/auth/status');
      setAuthStatus(st);
    } catch {
      // ignore initial transient error
    }
  }, []);

  useEffect(() => {
    fetchAuthStatus();
  }, [fetchAuthStatus]);

  async function handleLogout() {
    try {
      await apiRequest('/api/v1/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    setAuthToken(null);
    setUser(null);
    setWorkspace('customer');
  }

  async function handleAdminPreviewSwitch(role: UserRole, entityId?: string) {
    setSwitchBusy(true);
    try {
      const res = await apiRequest<{ token: string; user: AuthUser }>('/api/v1/auth/preview-role', {
        method: 'POST',
        body: JSON.stringify({ role, entityId }),
      });
      setAuthToken(res.token);
      setUser(res.user);
      if (role === 'ADMIN') setWorkspace('admin');
      else if (role === 'TECHNICIAN' || role === 'SERVICE_CENTER') setWorkspace('technician');
      else setWorkspace('customer');
      setMobileMenuOpen(false);
    } catch {
      // ignore
    } finally {
      setSwitchBusy(false);
    }
  }

  const canSwitchPreview = Boolean(user && (user.role === 'ADMIN' || user.is_preview));

  const workspaceBreadcrumb =
    workspace === 'customer'
      ? 'พอร์ทัลลูกค้า'
      : workspace === 'technician'
        ? 'พอร์ทัลช่างและศูนย์บริการ'
        : 'พอร์ทัลผู้ดูแลระบบ';

  const navItems: { key: WorkspaceKey; label: string; icon: typeof ClipboardList }[] = [
    { key: 'customer', label: 'พอร์ทัลลูกค้า', icon: ClipboardList },
    { key: 'technician', label: 'ช่าง / ศูนย์บริการ', icon: Wrench },
    { key: 'admin', label: 'ผู้ดูแลระบบ & KPI', icon: LayoutDashboard },
  ];

  const SidebarContent = (
    <div className="flex flex-col h-full bg-white border-r border-[#E2E6ED]">
      <div className="px-6 py-5 border-b border-[#E2E6ED]">
        <button
          type="button"
          onClick={() => {
            setWorkspace('customer');
            setCustomerSubTab('intake');
            setMobileMenuOpen(false);
          }}
          className="text-left text-[17px] font-semibold tracking-tight text-[#0F3557] whitespace-nowrap"
        >
          IT Repair Dispatch
        </button>
      </div>

      <nav className="flex-1 px-3 py-5 space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = workspace === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => {
                setWorkspace(item.key);
                setMobileMenuOpen(false);
              }}
              className={`w-full flex items-center gap-3 px-3.5 py-2.5 text-[14px] font-medium transition-colors whitespace-nowrap ${
                active
                  ? 'bg-[#F1F4F8] text-[#0F3557]'
                  : 'text-[#475569] hover:bg-[#F7F8FA] hover:text-[#0F172A]'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span>{item.label}</span>
            </button>
          );
        })}

        {canSwitchPreview && authStatus && (
          <div className="mt-6 pt-5 border-t border-[#E2E6ED] px-2 space-y-2.5">
            <p className="text-[11px] font-medium text-[#64748B]">สลับมุมมองทดสอบสิทธิ์</p>
            <button
              type="button"
              disabled={switchBusy}
              onClick={() => handleAdminPreviewSwitch('ADMIN')}
              className={`w-full text-left px-2.5 py-1.5 text-[12px] border transition-colors ${
                user?.role === 'ADMIN'
                  ? 'border-[#0F3557] bg-[#F1F4F8] text-[#0F3557] font-medium'
                  : 'border-[#E2E6ED] text-[#475569] hover:border-[#CBD5E1]'
              }`}
            >
              ผู้ดูแลระบบ (Admin)
            </button>
            <select
              disabled={switchBusy}
              value={user?.role === 'TECHNICIAN' ? user.linked_entity_id ?? '' : ''}
              onChange={(e) => {
                if (e.target.value) handleAdminPreviewSwitch('TECHNICIAN', e.target.value);
              }}
              className="w-full px-2.5 py-1.5 text-[12px] border border-[#E2E6ED] bg-white text-[#334155]"
            >
              <option value="">มุมมองช่าง...</option>
              {authStatus.sampleTechnicians.map((t) => (
                <option key={t.technician_id} value={t.technician_id}>
                  {t.technician_name}
                </option>
              ))}
            </select>
            <select
              disabled={switchBusy}
              value={user?.role === 'SERVICE_CENTER' ? user.linked_entity_id ?? '' : ''}
              onChange={(e) => {
                if (e.target.value) handleAdminPreviewSwitch('SERVICE_CENTER', e.target.value);
              }}
              className="w-full px-2.5 py-1.5 text-[12px] border border-[#E2E6ED] bg-white text-[#334155]"
            >
              <option value="">มุมมองศูนย์บริการ...</option>
              {authStatus.sampleCenters.map((c) => (
                <option key={c.center_id} value={c.center_id}>
                  {c.center_name}
                </option>
              ))}
            </select>
          </div>
        )}
      </nav>

      <div className="p-4 border-t border-[#E2E6ED] space-y-2.5">
        {user ? (
          <>
            <div className="text-[13px]">
              <p className="font-medium text-[#0F172A] truncate">{user.display_name}</p>
              <p className="text-[12px] text-[#64748B]">
                {ROLE_LABEL[user.role]}
                {user.is_preview ? ' · โหมดทดสอบ' : ''}
              </p>
            </div>
            <button
              type="button"
              onClick={handleLogout}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 border border-[#CBD5E1] text-[12px] text-[#475569] hover:text-[#0F172A] hover:bg-[#F7F8FA]"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>ออกจากระบบ</span>
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => {
              setWorkspace('admin');
              setMobileMenuOpen(false);
            }}
            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 border border-[#0F3557] text-[#0F3557] hover:bg-[#F1F4F8] text-[12px] font-medium"
          >
            <Shield className="w-3.5 h-3.5" />
            <span>{authStatus?.setupRequired ? 'ตั้งค่า Admin ครั้งแรก' : 'เข้าสู่ระบบเจ้าหน้าที่'}</span>
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-[#F7F8FA] text-[#0F172A]">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-[256px] shrink-0 sticky top-0 h-screen">
        {SidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="w-[264px] h-full relative z-10">{SidebarContent}</div>
          <div
            className="flex-1 bg-black/40"
            onClick={() => setMobileMenuOpen(false)}
          />
          <button
            type="button"
            aria-label="ปิดเมนู"
            onClick={() => setMobileMenuOpen(false)}
            className="fixed top-4 right-4 z-20 p-2 bg-white text-[#0F172A] border border-[#E2E6ED]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-30 h-14 bg-white border-b border-[#E2E6ED] px-4 lg:px-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              aria-label="เปิดเมนู"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 text-[#334155] border border-[#E2E6ED]"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2 text-[13px] truncate">
              <span className="text-[#64748B] hidden sm:inline">SRS-ITR-001</span>
              <span className="text-[#CBD5E1] hidden sm:inline">/</span>
              <span className="font-medium text-[#0F172A] truncate">{workspaceBreadcrumb}</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              setWorkspace('customer');
              setCustomerSubTab('intake');
            }}
            className="px-4 py-1.5 bg-[#0F3557] hover:bg-[#0A2540] text-white text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors"
          >
            แจ้งซ่อมใหม่
          </button>
        </header>

        <main className="flex-1 px-4 lg:px-8 py-6 max-w-[1280px] w-full mx-auto">
          <Suspense
            fallback={
              <div className="py-12 text-center text-[14px] text-[#64748B]">
                กำลังโหลดหน้าจอ...
              </div>
            }
          >
            {workspace === 'customer' && (
              <CustomerPortal user={user} initialTab={customerSubTab} />
            )}

            {workspace === 'technician' &&
              (user && (user.role === 'TECHNICIAN' || user.role === 'SERVICE_CENTER' || user.role === 'ADMIN') ? (
                <TechnicianPortal user={user} />
              ) : (
                <AuthGatePanel
                  title="เข้าสู่ระบบช่างและศูนย์บริการ"
                  description="กรุณาเข้าสู่ระบบด้วยบัญชีช่าง/ศูนย์บริการ หรือตั้งค่าบัญชีผู้ดูแลระบบเพื่อสลับมุมมองทดสอบการทำงาน"
                  authStatus={authStatus}
                  onAuthenticated={(u) => {
                    setUser(u);
                    if (u.role === 'ADMIN') setWorkspace('technician');
                  }}
                  onStatusRefresh={fetchAuthStatus}
                />
              ))}

            {workspace === 'admin' &&
              (user && user.role === 'ADMIN' ? (
                <AdminPortal />
              ) : (
                <AuthGatePanel
                  title="เข้าสู่ระบบผู้ดูแลระบบ (Admin Portal)"
                  description="จัดการข้อมูลหลัก ศูนย์บริการ ช่าง พื้นที่ให้บริการ กฎการจับคู่ (Versioning) และติดตามตัวชี้วัด KPI"
                  authStatus={authStatus}
                  onAuthenticated={(u) => {
                    setUser(u);
                    if (u.role === 'ADMIN') setWorkspace('admin');
                  }}
                  onStatusRefresh={fetchAuthStatus}
                />
              ))}
          </Suspense>
        </main>
      </div>
    </div>
  );
}
