import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchExternalNotification } from './notifications.ts';
import type { NotificationLogRecord } from '../src/shared/srs.ts';

const sampleNote: NotificationLogRecord = {
  notification_id: 'NTF-000001',
  job_id: 'JOB-000001',
  recipient_type: 'TECHNICIAN',
  recipient_id: 'TEC-000001',
  channel: 'IN_APP',
  template_code: 'JOB_ASSIGNED_ALERT',
  summary: 'มอบหมายงาน JOB-000001 กรุณาตอบรับภายใน 30 นาที',
  delivery_status: 'SENT',
  sent_at: '2026-12-27T09:00:00.000Z',
};

describe('notifications - dispatchExternalNotification', () => {
  it('returns empty array when no external channels are configured', async () => {
    const res = await dispatchExternalNotification(sampleNote, fetch, {});
    assert.deepEqual(res, []);
  });

  it('sends LINE push message and Resend email when configured', async () => {
    const calls: { url: string; method?: string }[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const results = await dispatchExternalNotification(sampleNote, mockFetch, {
      lineChannelAccessToken: 'line-token',
      lineDefaultTo: 'U123456',
      resendApiKey: 're_123',
      notifyFromEmail: 'noreply@example.com',
      notifyDefaultEmail: 'ops@example.com',
    });

    assert.equal(results.length, 2);
    assert.equal(results[0].channel, 'LINE');
    assert.equal(results[0].ok, true);
    assert.equal(results[1].channel, 'EMAIL');
    assert.equal(results[1].ok, true);
    assert.equal(calls[0].url, 'https://api.line.me/v2/bot/message/push');
    assert.equal(calls[1].url, 'https://api.resend.com/emails');
  });

  it('handles HTTP errors and network failures gracefully without throwing', async () => {
    const mockFetch = (async () => {
      throw new Error('network down');
    }) as typeof fetch;

    const results = await dispatchExternalNotification(sampleNote, mockFetch, {
      notifyWebhookUrl: 'https://hooks.example.com/notify',
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].channel, 'WEBHOOK');
    assert.equal(results[0].ok, false);
    assert.equal(results[0].detail, 'network down');
  });
});
