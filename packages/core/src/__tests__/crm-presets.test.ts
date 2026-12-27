import { describe, it, expect, vi } from 'vitest';
import {
  CRM_WEBHOOK_PRESETS,
  listCrmWebhookPresets,
  validateCrmWebhookUrl,
  redactCrmWebhookEvent,
  mapCrmWebhookPayload,
  generateIdempotencyKey,
  signCrmWebhookRequest,
  verifyCrmWebhookSignature,
  buildCrmWebhookRequest,
  CrmWebhookPresetDispatcher,
  type CrmWebhookEventInput,
  type CrmWebhookPresetId,
} from '../crm/crm-presets.js';
import { SsrfViolationError } from '../security/ssrf-guard.js';

describe('CRM Webhook Presets (HubSpot, Salesforce, Zendesk, Generic Signed Webhook)', () => {
  const baseEvent: CrmWebhookEventInput = {
    eventId: 'evt_call_2026_001',
    tenantId: 'tenant_acme_hvac_001',
    eventType: 'escalation.triggered',
    occurredAt: '2026-12-27T01:00:00.000Z',
    subject: 'Urgent Furnace Failure Escalation',
    summary: 'Caller reports no heat in sub-zero weather and requested live dispatch.',
    transcript: 'Customer: My furnace stopped working. Please send a technician today.',
    reason: 'Emergency no-heat escalation',
    priority: 'urgent',
    status: 'new',
    callSid: 'CA9876543210abcdef',
    conversationId: 'conv_voice_7788',
    channel: 'voice',
    sentimentScore: -0.65,
    csatScore: 2,
    tags: ['hvac', 'winter-emergency'],
    customer: {
      name: 'Jordan Rivera',
      phone: '+15551234567',
      email: 'jordan.rivera@example.com',
      externalId: 'cust_42',
    },
    metadata: {
      zipCode: '60601',
      equipmentModel: 'Trane XV95',
    },
  };

  it('lists all 4 built-in CRM webhook presets with signing and retry metadata', () => {
    const presets = listCrmWebhookPresets();
    expect(presets.map((p) => p.id).sort()).toEqual(['generic', 'hubspot', 'salesforce', 'zendesk']);
    expect(CRM_WEBHOOK_PRESETS.hubspot.signatureHeader).toBe('X-HubSpot-Signature-v3');
    expect(CRM_WEBHOOK_PRESETS.salesforce.signatureHeader).toBe('X-Salesforce-Signature');
    expect(CRM_WEBHOOK_PRESETS.zendesk.signatureHeader).toBe('X-Zendesk-Webhook-Signature');
    expect(CRM_WEBHOOK_PRESETS.generic.signatureHeader).toBe('X-Customer-Service-Signature');
  });

  describe('Provider Payload Mappers', () => {
    it('formats HubSpot CRM v3 Ticket payload', () => {
      const payload = mapCrmWebhookPayload('hubspot', baseEvent) as any;
      expect(payload.properties).toBeDefined();
      expect(payload.properties.hs_ticket_priority).toBe('HIGH');
      expect(payload.properties.subject).toBe('Urgent Furnace Failure Escalation');
      expect(payload.properties.source_type).toBe('VOICE');
      expect(payload.properties.customer_phone).toBe('+15551234567');
      expect(payload.properties.customer_email).toBe('jordan.rivera@example.com');
      expect(payload.properties.ai_call_sid).toBe('CA9876543210abcdef');
      expect(payload.properties.ai_tenant_id).toBe('tenant_acme_hvac_001');
      expect(payload.properties.content).toContain('Emergency no-heat escalation');
    });

    it('formats Salesforce sObject Case payload', () => {
      const payload = mapCrmWebhookPayload('salesforce', baseEvent) as any;
      expect(payload.Subject).toBe('Urgent Furnace Failure Escalation');
      expect(payload.Priority).toBe('High');
      expect(payload.Origin).toBe('Phone');
      expect(payload.Type).toBe('Escalation');
      expect(payload.SuppliedPhone).toBe('+15551234567');
      expect(payload.SuppliedEmail).toBe('jordan.rivera@example.com');
      expect(payload.SuppliedName).toBe('Jordan Rivera');
      expect(payload.External_Call_Id__c).toBe('CA9876543210abcdef');
      expect(payload.Tenant_Id__c).toBe('tenant_acme_hvac_001');
      expect(payload.Description).toContain('no heat');
    });

    it('formats Zendesk Support Tickets v2 payload', () => {
      const payload = mapCrmWebhookPayload('zendesk', baseEvent) as any;
      expect(payload.ticket).toBeDefined();
      expect(payload.ticket.subject).toBe('Urgent Furnace Failure Escalation');
      expect(payload.ticket.priority).toBe('urgent');
      expect(payload.ticket.type).toBe('incident');
      expect(payload.ticket.comment.public).toBe(false);
      expect(payload.ticket.comment.body).toContain('CA9876543210abcdef');
      expect(payload.ticket.external_id).toBe('evt_call_2026_001');
      expect(payload.ticket.tags).toEqual(
        expect.arrayContaining(['ai-customer-service', 'escalation.triggered', 'hvac', 'winter-emergency'])
      );
      expect(payload.ticket.requester).toEqual({
        name: 'Jordan Rivera',
        email: 'jordan.rivera@example.com',
        phone: '+15551234567',
      });
    });

    it('formats Generic signed webhook envelope payload', () => {
      const payload = mapCrmWebhookPayload('generic', baseEvent) as any;
      expect(payload.id).toBe('evt_call_2026_001');
      expect(payload.apiVersion).toBe('2026-01');
      expect(payload.source).toBe('ai-customer-service');
      expect(payload.event).toBe('escalation.triggered');
      expect(payload.tenantId).toBe('tenant_acme_hvac_001');
      expect(payload.data.callSid).toBe('CA9876543210abcdef');
      expect(payload.data.customer.phone).toBe('+15551234567');
    });
  });

  describe('HMAC Signature Generation & Constant-Time Verification', () => {
    const secret = 'whsec_test_super_secret_signing_key_999';
    const fixedNowMs = 1_766_800_000_000;
    const presetUrls: Record<CrmWebhookPresetId, string> = {
      hubspot: 'https://api.hubapi.com/crm/v3/objects/tickets',
      salesforce: 'https://acme.my.salesforce.com/services/data/v59.0/sobjects/Case',
      zendesk: 'https://acme.zendesk.com/api/v2/tickets.json',
      generic: 'https://hooks.example.com/webhooks/customer-service',
    };

    for (const preset of ['hubspot', 'salesforce', 'zendesk', 'generic'] as CrmWebhookPresetId[]) {
      it(`signs and verifies ${preset} webhook requests and rejects tampering or replay`, () => {
        const built = buildCrmWebhookRequest(
          {
            preset,
            endpointUrl: presetUrls[preset],
            signingSecret: secret,
          },
          baseEvent,
          { nowMs: fixedNowMs }
        );

        const def = CRM_WEBHOOK_PRESETS[preset];
        expect(built.signature).toBeTruthy();
        expect(built.headers[def.signatureHeader]).toBe(built.signature);
        expect(built.headers[def.timestampHeader]).toBe(built.timestamp);
        expect(built.headers['Idempotency-Key']).toBe(built.idempotencyKey);

        // Valid verification
        const valid = verifyCrmWebhookSignature({
          preset,
          secret,
          body: built.body,
          url: built.url,
          method: built.method,
          providedSignature: built.headers[def.signatureHeader],
          providedTimestamp: built.headers[def.timestampHeader],
          nowMs: fixedNowMs + 15_000,
        });
        expect(valid).toEqual({ valid: true, preset });

        // Tampered body fails
        const tampered = verifyCrmWebhookSignature({
          preset,
          secret,
          body: built.body + ' ',
          url: built.url,
          method: built.method,
          providedSignature: built.headers[def.signatureHeader],
          providedTimestamp: built.headers[def.timestampHeader],
          nowMs: fixedNowMs + 15_000,
        });
        expect(tampered.valid).toBe(false);
        expect(tampered.reason).toBe('signature_mismatch');

        // Wrong secret fails
        const wrongSecret = verifyCrmWebhookSignature({
          preset,
          secret: 'wrong_secret',
          body: built.body,
          url: built.url,
          method: built.method,
          providedSignature: built.headers[def.signatureHeader],
          providedTimestamp: built.headers[def.timestampHeader],
          nowMs: fixedNowMs + 15_000,
        });
        expect(wrongSecret.valid).toBe(false);
        expect(wrongSecret.reason).toBe('signature_mismatch');

        // Replayed/expired timestamp (> 300s) fails
        const expired = verifyCrmWebhookSignature({
          preset,
          secret,
          body: built.body,
          url: built.url,
          method: built.method,
          providedSignature: built.headers[def.signatureHeader],
          providedTimestamp: built.headers[def.timestampHeader],
          nowMs: fixedNowMs + 301_000,
          maxTimestampAgeSeconds: 300,
        });
        expect(expired.valid).toBe(false);
        expect(expired.reason).toBe('timestamp_expired');
      });
    }

    it('rejects HubSpot v3 signature when target URL is modified', () => {
      const body = '{"properties":{"subject":"Test"}}';
      const signed = signCrmWebhookRequest({
        preset: 'hubspot',
        secret,
        body,
        url: 'https://api.hubapi.com/crm/v3/objects/tickets',
        timestampMs: fixedNowMs,
      });

      const mismatchedUrl = verifyCrmWebhookSignature({
        preset: 'hubspot',
        secret,
        body,
        url: 'https://api.hubapi.com/crm/v3/objects/contacts',
        providedSignature: signed.signature,
        providedTimestamp: signed.timestamp,
        nowMs: fixedNowMs,
      });
      expect(mismatchedUrl.valid).toBe(false);
      expect(mismatchedUrl.reason).toBe('signature_mismatch');
    });
  });

  describe('SSRF Private-IP, Loopback, Metadata & Insecure URL Rejection', () => {
    const blockedUrls = [
      'https://127.0.0.1/webhook',
      'https://localhost:8443/webhook',
      'https://10.0.0.15/internal',
      'https://172.16.42.9/internal',
      'https://192.168.1.50/router',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/cgnat',
      'https://[::1]/webhook',
      'https://[::ffff:127.0.0.1]/webhook',
      'https://[::ffff:169.254.169.254]/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://postgres:5432/query',
      'https://internal.service.local/hook',
      'http://hooks.example.com/non-tls',
      'https://admin:password@hooks.example.com/hook',
      'file:///etc/passwd',
      'ftp://hooks.example.com/file',
    ];

    it('rejects all private IPs, metadata endpoints, IPv4-mapped IPv6, userinfo, and non-HTTPS URLs', () => {
      for (const badUrl of blockedUrls) {
        expect(() => validateCrmWebhookUrl(badUrl)).toThrow(SsrfViolationError);
      }

      const ok = validateCrmWebhookUrl('https://api.hubapi.com/crm/v3/objects/tickets');
      expect(ok.hostname).toBe('api.hubapi.com');
    });

    it('fails fast in CrmWebhookPresetDispatcher without issuing any fetch call on SSRF URL', async () => {
      const mockFetch = vi.fn();
      await expect(
        CrmWebhookPresetDispatcher.dispatch(
          {
            preset: 'hubspot',
            endpointUrl: 'https://169.254.169.254/latest/meta-data/',
            signingSecret: 'secret',
          },
          baseEvent,
          { fetchFn: mockFetch as any }
        )
      ).rejects.toThrow(SsrfViolationError);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('PII Redaction & Contact Masking', () => {
    const leakyEvent: CrmWebhookEventInput = {
      ...baseEvent,
      summary:
        'Caller read card 4111-2222-3333-4444 and SSN 123-45-6789 using Bearer superSecretTok999 and key sk-AbCdEfGhIjKlMnOpQrStUvWx',
      transcript: 'Email me at private.user@acme.org or call 555-867-5309.',
      metadata: {
        zipCode: '60601',
        apiKey: 'live_key_should_never_leak',
        customerSsn: '123-45-6789',
        nested: {
          password: 'PlaintextPassword123!',
          note: 'Card 5500 1111 2222 3333 on file',
        },
      },
    };

    it('redacts credit cards, SSNs, bearer tokens, API keys, and sensitive metadata keys by default', () => {
      const built = buildCrmWebhookRequest(
        {
          preset: 'zendesk',
          endpointUrl: 'https://acme.zendesk.com/api/v2/tickets.json',
          signingSecret: 'whsec_zendesk_123',
        },
        leakyEvent
      );

      expect(built.redactedFieldsCount).toBeGreaterThanOrEqual(4);
      expect(built.body).not.toContain('4111-2222-3333-4444');
      expect(built.body).not.toContain('123-45-6789');
      expect(built.body).not.toContain('superSecretTok999');
      expect(built.body).not.toContain('sk-AbCdEfGhIjKlMnOpQrStUvWx');
      expect(built.body).toContain('[REDACTED_CREDIT_CARD]');
      expect(built.body).toContain('[REDACTED_SSN]');
      expect(built.body).toContain('[REDACTED_API_KEY]');

      const { event: scrubbed } = redactCrmWebhookEvent(leakyEvent);
      expect((scrubbed.metadata as any).apiKey).toBe('[REDACTED]');
      expect((scrubbed.metadata as any).customerSsn).toBe('[REDACTED]');
      expect((scrubbed.metadata as any).nested.password).toBe('[REDACTED]');
      expect((scrubbed.metadata as any).nested.note).toContain('[REDACTED_CREDIT_CARD]');
      expect((scrubbed.metadata as any).zipCode).toBe('60601');
    });

    it('masks structured contact email/phone and inline emails/phones when maskContactIdentifiers is enabled', () => {
      const built = buildCrmWebhookRequest(
        {
          preset: 'salesforce',
          endpointUrl: 'https://acme.my.salesforce.com/services/data/v59.0/sobjects/Case',
          signingSecret: 'whsec_sf_123',
          redactPii: true,
          maskContactIdentifiers: true,
        },
        leakyEvent
      );

      const payload = built.payload as any;
      expect(payload.SuppliedEmail).toBe('j***@example.com');
      expect(payload.SuppliedPhone).toBe('***-***-4567');
      expect(built.body).not.toContain('private.user@acme.org');
      expect(built.body).not.toContain('555-867-5309');
      expect(built.body).toContain('[REDACTED_EMAIL]');
      expect(built.body).toContain('[REDACTED_PHONE]');
    });
  });

  describe('Retry Policy & Deterministic Idempotency Headers', () => {
    it('preserves deterministic Idempotency-Key and increments delivery attempt across retries', async () => {
      const capturedHeaders: Record<string, string>[] = [];
      const backoffDelays: number[] = [];
      let callCount = 0;

      const mockFetch = vi.fn().mockImplementation(async (_url, init) => {
        callCount++;
        capturedHeaders.push({ ...(init.headers as Record<string, string>) });
        if (callCount < 3) {
          return {
            ok: false,
            status: callCount === 1 ? 503 : 429,
            text: async () => 'Temporarily unavailable',
          };
        }
        return {
          ok: true,
          status: 201,
          text: async () => JSON.stringify({ id: 'hs_ticket_888' }),
        };
      });

      const result = await CrmWebhookPresetDispatcher.dispatch(
        {
          preset: 'hubspot',
          endpointUrl: 'https://api.hubapi.com/crm/v3/objects/tickets',
          signingSecret: 'whsec_retry_test',
          apiKey: 'pat-na1-test-token',
          retryPolicy: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 1000 },
        },
        baseEvent,
        {
          fetchFn: mockFetch as any,
          sleepFn: async (ms) => {
            backoffDelays.push(ms);
          },
          nowFn: () => 1_766_800_000_000,
        }
      );

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(201);
      expect(result.attempts).toBe(3);
      expect(backoffDelays).toEqual([100, 200]);

      const expectedKey = generateIdempotencyKey('hubspot', baseEvent);
      expect(result.idempotencyKey).toBe(expectedKey);
      expect(capturedHeaders.map((h) => h['Idempotency-Key'])).toEqual([
        expectedKey,
        expectedKey,
        expectedKey,
      ]);
      expect(capturedHeaders.map((h) => h['X-Webhook-Delivery-Attempt'])).toEqual(['1', '2', '3']);
      expect(capturedHeaders[0]['Authorization']).toBe('Bearer pat-na1-test-token');
    });

    it('does not retry non-retryable 400 Bad Request errors', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => 'Invalid ticket schema',
      });

      const result = await CrmWebhookPresetDispatcher.dispatch(
        {
          preset: 'zendesk',
          endpointUrl: 'https://acme.zendesk.com/api/v2/tickets.json',
          signingSecret: 'whsec_zd_test',
          retryPolicy: { maxAttempts: 3 },
        },
        baseEvent,
        {
          fetchFn: mockFetch as any,
          sleepFn: async () => {},
        }
      );

      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(400);
      expect(result.attempts).toBe(1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });
});
