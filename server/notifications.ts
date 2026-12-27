import type { NotificationLogRecord } from '../src/shared/srs.ts';

export interface NotificationDispatchResult {
  channel: 'LINE' | 'EMAIL' | 'WEBHOOK' | 'IN_APP';
  ok: boolean;
  detail?: string;
}

export interface NotificationEnvConfig {
  lineChannelAccessToken?: string;
  lineDefaultTo?: string;
  resendApiKey?: string;
  notifyFromEmail?: string;
  notifyDefaultEmail?: string;
  notifyWebhookUrl?: string;
}

export function readNotificationEnv(): NotificationEnvConfig {
  return {
    lineChannelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim() || undefined,
    lineDefaultTo: process.env.LINE_DEFAULT_TO?.trim() || undefined,
    resendApiKey: process.env.RESEND_API_KEY?.trim() || undefined,
    notifyFromEmail: process.env.NOTIFY_FROM_EMAIL?.trim() || undefined,
    notifyDefaultEmail: process.env.NOTIFY_DEFAULT_EMAIL?.trim() || undefined,
    notifyWebhookUrl: process.env.NOTIFY_WEBHOOK_URL?.trim() || undefined,
  };
}

export function getExternalNotificationStatus() {
  const cfg = readNotificationEnv();
  return {
    lineConfigured: Boolean(cfg.lineChannelAccessToken && cfg.lineDefaultTo),
    emailConfigured: Boolean(cfg.resendApiKey && cfg.notifyFromEmail && cfg.notifyDefaultEmail),
    webhookConfigured: Boolean(cfg.notifyWebhookUrl),
  };
}

export async function dispatchExternalNotification(
  note: NotificationLogRecord,
  fetchImpl: typeof fetch = fetch,
  envConfig: NotificationEnvConfig = readNotificationEnv(),
): Promise<NotificationDispatchResult[]> {
  const results: NotificationDispatchResult[] = [];
  const textBody = `[IT Repair Dispatch] ${note.template_code}\nงาน: ${note.job_id}\nผู้รับ: ${note.recipient_type} (${note.recipient_id})\n${note.summary}`;

  // 1. LINE Messaging API (Push Message)
  if (envConfig.lineChannelAccessToken && envConfig.lineDefaultTo) {
    try {
      const res = await fetchImpl('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${envConfig.lineChannelAccessToken}`,
        },
        body: JSON.stringify({
          to: envConfig.lineDefaultTo,
          messages: [{ type: 'text', text: textBody }],
        }),
      });
      results.push({
        channel: 'LINE',
        ok: res.ok,
        detail: res.ok ? 'sent' : `HTTP ${res.status}`,
      });
    } catch (err) {
      results.push({ channel: 'LINE', ok: false, detail: (err as Error).message });
    }
  }

  // 2. Resend Email API
  if (envConfig.resendApiKey && envConfig.notifyFromEmail && envConfig.notifyDefaultEmail) {
    try {
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${envConfig.resendApiKey}`,
        },
        body: JSON.stringify({
          from: envConfig.notifyFromEmail,
          to: [envConfig.notifyDefaultEmail],
          subject: `[IT Repair Dispatch] ${note.job_id} - ${note.template_code}`,
          text: textBody,
        }),
      });
      results.push({
        channel: 'EMAIL',
        ok: res.ok,
        detail: res.ok ? 'sent' : `HTTP ${res.status}`,
      });
    } catch (err) {
      results.push({ channel: 'EMAIL', ok: false, detail: (err as Error).message });
    }
  }

  // 3. Generic Webhook (Slack / Discord / Custom)
  if (envConfig.notifyWebhookUrl) {
    try {
      const res = await fetchImpl(envConfig.notifyWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notification_id: note.notification_id,
          job_id: note.job_id,
          recipient_type: note.recipient_type,
          recipient_id: note.recipient_id,
          template_code: note.template_code,
          summary: note.summary,
          sent_at: note.sent_at,
        }),
      });
      results.push({
        channel: 'WEBHOOK',
        ok: res.ok,
        detail: res.ok ? 'sent' : `HTTP ${res.status}`,
      });
    } catch (err) {
      results.push({ channel: 'WEBHOOK', ok: false, detail: (err as Error).message });
    }
  }

  return results;
}
