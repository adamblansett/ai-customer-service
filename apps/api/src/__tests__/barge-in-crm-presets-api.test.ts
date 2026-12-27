import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { getDatabase, closeDatabase, seedDatabase } from '@customer-service/db';
import { verifyCrmWebhookSignature } from '@customer-service/core';
import { createApp } from '../app.js';
import type { Express } from 'express';

describe('Barge-In Benchmark & CRM Webhook Presets API Endpoints', () => {
  let db: Awaited<ReturnType<typeof getDatabase>>;
  let app: Express;
  let adminToken: string;
  let tenant1Id: string;

  beforeAll(async () => {
    db = await getDatabase({ useEmbedded: true });
    const seed = await seedDatabase(db);
    tenant1Id = seed.tenant1Id;
    app = createApp(db);

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@acme-hvac.example.com', password: 'DevPassword123!' });
    adminToken = loginRes.body.token;
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('lists all 4 CRM webhook presets via GET /crm/webhook-presets', async () => {
    const res = await request(app)
      .get(`/api/v1/tenants/${tenant1Id}/crm/webhook-presets`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.presets).toHaveLength(4);
    const ids = res.body.presets.map((p: any) => p.id).sort();
    expect(ids).toEqual(['generic', 'hubspot', 'salesforce', 'zendesk']);
  });

  it('previews signed, PII-redacted CRM webhook requests and blocks SSRF private IPs', async () => {
    const secret = 'whsec_api_preview_secret';
    const previewRes = await request(app)
      .post(`/api/v1/tenants/${tenant1Id}/crm/webhook-presets/preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        preset: 'hubspot',
        endpointUrl: 'https://api.hubapi.com/crm/v3/objects/tickets',
        signingSecret: secret,
        apiKey: 'pat-secret-token',
        event: {
          eventId: 'evt_api_100',
          eventType: 'callback.requested',
          summary: 'Caller SSN 123-45-6789 card 4111-2222-3333-4444 needs urgent furnace repair',
          customer: { name: 'Alex Chen', phone: '+15551112222', email: 'alex@example.com' },
        },
      });

    expect(previewRes.status).toBe(200);
    expect(previewRes.body.preset).toBe('hubspot');
    expect(previewRes.body.redactedFieldsCount).toBeGreaterThanOrEqual(1);
    expect(previewRes.body.headers.Authorization).toBe('Bearer [REDACTED]');
    expect(previewRes.body.headers['Idempotency-Key']).toContain('evt_api_100');
    expect(JSON.stringify(previewRes.body.payload)).not.toContain('123-45-6789');
    expect(JSON.stringify(previewRes.body.payload)).not.toContain('4111-2222-3333-4444');

    const verified = verifyCrmWebhookSignature({
      preset: 'hubspot',
      secret,
      body: JSON.stringify(previewRes.body.payload),
      url: previewRes.body.url,
      method: 'POST',
      providedSignature: previewRes.body.signature,
      providedTimestamp: previewRes.body.timestamp,
    });
    expect(verified.valid).toBe(true);

    // SSRF rejection returns 400
    const ssrfRes = await request(app)
      .post(`/api/v1/tenants/${tenant1Id}/crm/webhook-presets/preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        preset: 'zendesk',
        endpointUrl: 'https://169.254.169.254/latest/meta-data/',
        event: { summary: 'SSRF probe' },
      });

    expect(ssrfRes.status).toBe(400);
    expect(ssrfRes.body.error).toContain('SSRFBlocked');
  });

  it('dispatches simulated .example.com CRM preset webhooks and runs sub-500ms barge-in benchmark via API', async () => {
    const dispatchRes = await request(app)
      .post(`/api/v1/tenants/${tenant1Id}/crm/webhook-presets/dispatch`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        preset: 'zendesk',
        endpointUrl: 'https://acme.zendesk.example.com/api/v2/tickets.json',
        signingSecret: 'whsec_zd_api',
        event: {
          eventId: 'evt_dispatch_1',
          eventType: 'escalation.triggered',
          summary: 'Escalate billing dispute to human specialist',
          customer: { phone: '+15559990000' },
        },
      });

    expect(dispatchRes.status).toBe(200);
    expect(dispatchRes.body.success).toBe(true);
    expect(dispatchRes.body.statusCode).toBe(202);
    expect(dispatchRes.body.attempts).toBe(1);

    const benchRes = await request(app)
      .post(`/api/v1/tenants/${tenant1Id}/telephony/barge-in/benchmark`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ iterations: 25, slaThresholdMs: 500 });

    expect(benchRes.status).toBe(200);
    expect(benchRes.body.overallSlaPassed).toBe(true);
    expect(benchRes.body.protocols).toHaveLength(2);
    for (const p of benchRes.body.protocols) {
      expect(p.slaPassed).toBe(true);
      expect(p.total.p95Ms).toBeLessThan(500);
    }
  });
});
