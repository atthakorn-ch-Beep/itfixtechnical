import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { app } from '../server.ts';
import { store } from './store.ts';

let server: http.Server;
let baseUrl = '';

async function apiJson<T = Record<string, unknown>>(
  path: string,
  options: RequestInit = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const body = (await res.json()) as T;
  return { status: res.status, body, headers: res.headers };
}

before(async () => {
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  delete process.env.ADMIN_PASSCODE;
  store.resetForTest();
});

describe('API Integration - Health & Auth RBAC', () => {
  it('GET /api/v1/health returns ok and active ruleVersion', async () => {
    const res = await apiJson<{ ok: boolean; service: string; ruleVersion: string }>('/api/v1/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.service, 'it-repair-dispatch-api');
    assert.ok(res.body.ruleVersion);
    assert.ok(res.headers.get('x-correlation-id'));
  });

  it('allows first-run admin setup, rejects second claim, and enforces RBAC on /api/v1/admin/*', async () => {
    const unauth = await apiJson('/api/v1/admin/dashboard');
    assert.equal(unauth.status, 401);

    const setup1 = await apiJson<{ token: string; user: { role: string } }>('/api/v1/auth/setup-admin', {
      method: 'POST',
      body: JSON.stringify({
        email: 'admin@itfix.local',
        displayName: 'System Admin',
        password: 'AdminPassword#2026',
      }),
    });
    assert.equal(setup1.status, 201);
    assert.equal(setup1.body.user.role, 'ADMIN');
    assert.ok(setup1.body.token);

    const setup2 = await apiJson<{ errorCode: string }>('/api/v1/auth/setup-admin', {
      method: 'POST',
      body: JSON.stringify({
        email: 'attacker@itfix.local',
        displayName: 'Attacker',
        password: 'Password#1234',
      }),
    });
    assert.equal(setup2.status, 409);
    assert.equal(setup2.body.errorCode, 'ADMIN_ALREADY_CLAIMED');

    const adminDash = await apiJson<{ kpi: { total_jobs: number } }>('/api/v1/admin/dashboard', {
      headers: { Authorization: `Bearer ${setup1.body.token}` },
    });
    assert.equal(adminDash.status, 200);
    assert.ok(adminDash.body.kpi.total_jobs > 0);
  });

  it('registers a customer and blocks customer from accessing admin endpoints (403)', async () => {
    const reg = await apiJson<{ token: string; user: { role: string } }>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'cust@example.com',
        password: 'CustomerPass#2026',
        customerName: 'บริษัท ทดสอบ จำกัด',
        customerType: 'COMPANY',
        phone: '081-234-5678',
      }),
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.body.user.role, 'CUSTOMER');

    const forbidden = await apiJson<{ errorCode: string }>('/api/v1/admin/dashboard', {
      headers: { Authorization: `Bearer ${reg.body.token}` },
    });
    assert.equal(forbidden.status, 403);
  });
});

describe('API Integration - Job Intake, Auto-Match & Tracking', () => {
  it('creates a repair job, auto-assigns a technician, and returns masked tracking info', async () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const preferredDate = tomorrow.toISOString().slice(0, 10);

    const createRes = await apiJson<{
      jobId: string;
      jobStatus: string;
      job: {
        job_id: string;
        job_status: string;
        active_assignment_id?: string;
        active_assignment?: { assignment_id: string; technician_id: string } | null;
      };
    }>('/api/v1/jobs', {
      method: 'POST',
      body: JSON.stringify({
        customerName: 'คุณทดสอบ ระบบ',
        customerType: 'INDIVIDUAL',
        phone: '0891234567',
        email: 'testuser@example.com',
        equipmentTypeId: 'EQ-001',
        symptomCode: 'BOOT_FAILURE',
        symptomDetail: 'เปิดเครื่องไม่ติด ไฟสถานะกระพริบแล้วดับ',
        provinceCode: '10',
        districtCode: '1004',
        subdistrictCode: '100402',
        addressDetail: '99 ถนนสีลม บางรัก',
        preferredDate,
        preferredTimeSlot: 'SLOT-AM',
        alternateTimeSlots: ['SLOT-PM'],
        urgency: 'NORMAL',
      }),
    });

    assert.equal(createRes.status, 201);
    assert.ok(createRes.body.job.job_id);
    assert.equal(createRes.body.job.job_status, 'ASSIGNED');
    assert.ok(createRes.body.job.active_assignment_id);
    assert.ok(createRes.body.job.active_assignment);

    const trackRes = await apiJson<{
      job_id: string;
      job_status: string;
      masked_phone: string;
      masked_email: string;
    }>(`/api/v1/jobs/${createRes.body.job.job_id}/tracking`);

    assert.equal(trackRes.status, 200);
    assert.equal(trackRes.body.job_id, createRes.body.job.job_id);
    assert.equal(trackRes.body.job_status, 'ASSIGNED');
    assert.notEqual(trackRes.body.masked_phone, '0891234567');
    assert.notEqual(trackRes.body.masked_email, 'testuser@example.com');
  });
});
