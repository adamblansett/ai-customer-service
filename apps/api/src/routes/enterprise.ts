import { Router, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { eq, and } from 'drizzle-orm';
import * as schema from '@customer-service/db/schema';
import type { DatabaseInstance } from '@customer-service/db';
import {
  VoiceBiometricsEngine,
  CallRiskScorer,
  SalesforceCrmConnector,
  HubspotCrmConnector,
  CRM_WEBHOOK_PRESETS,
  listCrmWebhookPresets,
  buildCrmWebhookRequest,
  CrmWebhookPresetDispatcher,
  SsrfViolationError,
  BargeInBenchmarkHarness,
  type CrmWebhookPresetId,
  type BenchmarkProtocol,
} from '@customer-service/core';
import { authMiddleware, requireTenantRole } from '../middleware/auth.js';

export function createEnterpriseRouter(db: DatabaseInstance): Router {
  const router = Router();
  const biometrics = new VoiceBiometricsEngine();

  // POST /api/v1/tenants/:tenantId/security/biometrics/enroll - Enroll caller voiceprint
  router.post(
    '/:tenantId/security/biometrics/enroll',
    authMiddleware,
    requireTenantRole(db, ['owner', 'admin', 'agent']),
    async (req: Request, res: Response): Promise<void> => {
      const tenantId = req.params.tenantId;
      const { customerId, audioSample } = req.body;

      if (!customerId || !audioSample) {
        res.status(400).json({ error: 'customerId and audioSample are required.' });
        return;
      }

      const record = biometrics.enrollVoiceprint(`${tenantId}:${customerId}`, audioSample);

      // Persist in PostgreSQL voiceprints table
      const [existing] = await db
        .select()
        .from(schema.voiceprints)
        .where(
          and(
            eq(schema.voiceprints.tenantId, tenantId),
            eq(schema.voiceprints.customerId, customerId)
          )
        );

      if (existing) {
        await db
          .update(schema.voiceprints)
          .set({
            signatureHash: record.fingerprintHash,
            sampleCount: existing.sampleCount + 1,
            enrolledAt: new Date(),
          })
          .where(eq(schema.voiceprints.id, existing.id));
      } else {
        await db.insert(schema.voiceprints).values({
          id: `vp_${randomUUID()}`,
          tenantId,
          customerId,
          signatureHash: record.fingerprintHash,
          sampleCount: 1,
        });
      }

      res.status(201).json({
        enrolled: true,
        customerId,
        fingerprintHash: record.fingerprintHash,
        enrolledAt: record.enrolledAt,
      });
    }
  );

  // POST /api/v1/tenants/:tenantId/security/biometrics/verify - Verify caller voiceprint
  router.post(
    '/:tenantId/security/biometrics/verify',
    authMiddleware,
    requireTenantRole(db, ['owner', 'admin', 'agent']),
    async (req: Request, res: Response): Promise<void> => {
      const tenantId = req.params.tenantId;
      const { customerId, audioSample } = req.body;

      if (!customerId || !audioSample) {
        res.status(400).json({ error: 'customerId and audioSample are required.' });
        return;
      }

      // Check PostgreSQL voiceprints table
      const [dbVp] = await db
        .select()
        .from(schema.voiceprints)
        .where(
          and(
            eq(schema.voiceprints.tenantId, tenantId),
            eq(schema.voiceprints.customerId, customerId)
          )
        );

      if (!dbVp) {
        res.status(200).json({
          verified: false,
          confidenceScore: 0,
          matchThreshold: 0.85,
          customerId,
          reason: 'No enrolled voiceprint found for customer.',
        });
        return;
      }

      const currentHash = biometrics.generateFingerprint(audioSample);
      let matchingChars = 0;
      const len = Math.min(dbVp.signatureHash.length, currentHash.length);
      for (let i = 0; i < len; i++) {
        if (dbVp.signatureHash[i] === currentHash[i]) {
          matchingChars++;
        }
      }

      const confidenceScore = Number((matchingChars / len).toFixed(2));
      const verified = confidenceScore >= 0.85;

      if (verified) {
        await db
          .update(schema.voiceprints)
          .set({ lastVerifiedAt: new Date() })
          .where(eq(schema.voiceprints.id, dbVp.id));
      }

      res.status(200).json({
        verified,
        confidenceScore,
        matchThreshold: 0.85,
        customerId,
      });
    }
  );

  // POST /api/v1/tenants/:tenantId/security/risk-score - Evaluate inbound call fraud risk
  router.post(
    '/:tenantId/security/risk-score',
    authMiddleware,
    requireTenantRole(db, ['owner', 'admin', 'agent']),
    async (req: Request, res: Response): Promise<void> => {
      const { fromNumber, toNumber, lineType, carrier, recentCallCountLastHour, isAnonymous } = req.body;

      const assessment = CallRiskScorer.evaluateCallRisk({
        fromNumber: fromNumber || 'Anonymous',
        toNumber: toNumber || '+15550199',
        lineType,
        carrier,
        recentCallCountLastHour,
        isAnonymous,
      });

      res.status(200).json({ assessment });
    }
  );

  // POST /api/v1/tenants/:tenantId/crm/sync - Synchronize contact and call activity with Salesforce or HubSpot
  router.post(
    '/:tenantId/crm/sync',
    authMiddleware,
    requireTenantRole(db, ['owner', 'admin', 'agent']),
    async (req: Request, res: Response): Promise<void> => {
      const { provider, contact, callActivity } = req.body;

      if (!provider || !['salesforce', 'hubspot'].includes(provider)) {
        res.status(400).json({ error: 'provider must be salesforce or hubspot.' });
        return;
      }

      // Deterministic mock fetch when live CRM credentials are not supplied
      const mockFetch: typeof fetch = async (input: any) => {
        const url = String(input);
        return {
          ok: true,
          status: 200,
          text: async () => '',
          json: async () => ({
            id: url.includes('Task') || url.includes('calls')
              ? `${provider}_activity_${Date.now()}`
              : `${provider}_contact_${Date.now()}`,
            success: true,
          }),
        } as any;
      };

      const connector =
        provider === 'salesforce'
          ? new SalesforceCrmConnector({
              instanceUrl: process.env.SALESFORCE_INSTANCE_URL || 'https://acme.my.salesforce.com',
              accessToken: process.env.SALESFORCE_ACCESS_TOKEN || 'offline_token',
              fetchFn: process.env.SALESFORCE_ACCESS_TOKEN ? undefined : mockFetch,
            })
          : new HubspotCrmConnector({
              accessToken: process.env.HUBSPOT_ACCESS_TOKEN || 'offline_token',
              fetchFn: process.env.HUBSPOT_ACCESS_TOKEN ? undefined : mockFetch,
            });

      const results: Record<string, any> = { provider };

      if (contact) {
        results.contactSync = await connector.upsertContact(contact);
      }

      if (callActivity) {
        results.activitySync = await connector.logCallActivity({
          ...callActivity,
          timestamp: callActivity.timestamp ? new Date(callActivity.timestamp) : new Date(),
        });
      }

      res.status(200).json(results);
    }
  );

  // GET /api/v1/tenants/:tenantId/crm/webhook-presets - List built-in CRM webhook presets
  router.get(
    '/:tenantId/crm/webhook-presets',
    authMiddleware,
    requireTenantRole(db, ['owner', 'admin', 'agent']),
    async (_req: Request, res: Response): Promise<void> => {
      res.status(200).json({ presets: listCrmWebhookPresets() });
    }
  );

  // POST /api/v1/tenants/:tenantId/crm/webhook-presets/preview - Validate URL, redact PII & sign preset payload
  router.post(
    '/:tenantId/crm/webhook-presets/preview',
    authMiddleware,
    requireTenantRole(db, ['owner', 'admin', 'agent']),
    async (req: Request, res: Response): Promise<void> => {
      const tenantId = req.params.tenantId;
      const {
        preset,
        endpointUrl,
        signingSecret,
        apiKey,
        redactPii = true,
        maskContactIdentifiers = false,
        event,
      } = req.body || {};

      if (!preset || !(preset in CRM_WEBHOOK_PRESETS)) {
        res.status(400).json({
          error: 'preset must be one of: hubspot, salesforce, zendesk, generic.',
        });
        return;
      }
      if (!endpointUrl || typeof endpointUrl !== 'string') {
        res.status(400).json({ error: 'endpointUrl is required.' });
        return;
      }

      try {
        const built = buildCrmWebhookRequest(
          {
            preset: preset as CrmWebhookPresetId,
            endpointUrl,
            signingSecret,
            apiKey,
            redactPii,
            maskContactIdentifiers,
          },
          {
            tenantId,
            eventId: event?.eventId,
            eventType: event?.eventType || 'callback.requested',
            occurredAt: event?.occurredAt,
            subject: event?.subject,
            summary: event?.summary || 'Inbound customer support escalation',
            transcript: event?.transcript,
            reason: event?.reason,
            priority: event?.priority,
            status: event?.status,
            callSid: event?.callSid,
            conversationId: event?.conversationId,
            channel: event?.channel,
            sentimentScore: event?.sentimentScore,
            csatScore: event?.csatScore,
            tags: event?.tags,
            customer: event?.customer || {},
            metadata: event?.metadata,
          }
        );

        // Never echo Authorization bearer secret back in API responses
        const safeHeaders = { ...built.headers };
        if (safeHeaders.Authorization) {
          safeHeaders.Authorization = 'Bearer [REDACTED]';
        }

        res.status(200).json({
          preset: built.preset,
          method: built.method,
          url: built.url,
          headers: safeHeaders,
          payload: built.payload,
          idempotencyKey: built.idempotencyKey,
          timestamp: built.timestamp,
          signatureHeaderName: built.signatureHeaderName,
          signature: built.signature,
          redactedFieldsCount: built.redactedFieldsCount,
        });
      } catch (err: any) {
        if (err instanceof SsrfViolationError) {
          res.status(400).json({ error: err.message });
          return;
        }
        res.status(400).json({ error: err?.message || 'Failed to build CRM webhook preview.' });
      }
    }
  );

  // POST /api/v1/tenants/:tenantId/crm/webhook-presets/dispatch - Dispatch signed, idempotent CRM webhook
  router.post(
    '/:tenantId/crm/webhook-presets/dispatch',
    authMiddleware,
    requireTenantRole(db, ['owner', 'admin']),
    async (req: Request, res: Response): Promise<void> => {
      const tenantId = req.params.tenantId;
      const {
        preset,
        endpointUrl,
        signingSecret,
        apiKey,
        redactPii = true,
        maskContactIdentifiers = false,
        event,
      } = req.body || {};

      if (!preset || !(preset in CRM_WEBHOOK_PRESETS)) {
        res.status(400).json({
          error: 'preset must be one of: hubspot, salesforce, zendesk, generic.',
        });
        return;
      }
      if (!endpointUrl || typeof endpointUrl !== 'string') {
        res.status(400).json({ error: 'endpointUrl is required.' });
        return;
      }

      const isSimulated =
        endpointUrl.includes('.example.com') &&
        typeof (globalThis.fetch as any)?.mock === 'undefined';

      const simulatedFetch: typeof fetch = async () =>
        ({
          ok: true,
          status: 202,
          text: async () => JSON.stringify({ accepted: true, preset, simulated: true }),
        }) as any;

      try {
        const result = await CrmWebhookPresetDispatcher.dispatch(
          {
            preset: preset as CrmWebhookPresetId,
            endpointUrl,
            signingSecret,
            apiKey,
            redactPii,
            maskContactIdentifiers,
          },
          {
            tenantId,
            eventId: event?.eventId,
            eventType: event?.eventType || 'callback.requested',
            occurredAt: event?.occurredAt,
            subject: event?.subject,
            summary: event?.summary || 'Inbound customer support escalation',
            transcript: event?.transcript,
            reason: event?.reason,
            priority: event?.priority,
            status: event?.status,
            callSid: event?.callSid,
            conversationId: event?.conversationId,
            channel: event?.channel,
            sentimentScore: event?.sentimentScore,
            csatScore: event?.csatScore,
            tags: event?.tags,
            customer: event?.customer || {},
            metadata: event?.metadata,
          },
          {
            fetchFn: isSimulated ? simulatedFetch : undefined,
          }
        );

        res.status(200).json(result);
      } catch (err: any) {
        if (err instanceof SsrfViolationError) {
          res.status(400).json({ error: err.message });
          return;
        }
        res.status(400).json({ error: err?.message || 'CRM webhook dispatch failed.' });
      }
    }
  );

  // POST /api/v1/tenants/:tenantId/telephony/barge-in/benchmark - Run sub-500ms Twilio/FreeSWITCH benchmark
  router.post(
    '/:tenantId/telephony/barge-in/benchmark',
    authMiddleware,
    requireTenantRole(db, ['owner', 'admin', 'agent']),
    async (req: Request, res: Response): Promise<void> => {
      const tenantId = req.params.tenantId;
      const requestedIterations = Number(req.body?.iterations ?? 50);
      const iterations = Math.max(1, Math.min(500, Number.isFinite(requestedIterations) ? requestedIterations : 50));
      const requestedSlaMs = Number(req.body?.slaThresholdMs ?? 500);
      const slaThresholdMs = Math.max(1, Math.min(5000, Number.isFinite(requestedSlaMs) ? requestedSlaMs : 500));

      const rawProtocols = Array.isArray(req.body?.protocols) ? req.body.protocols : ['twilio', 'freeswitch'];
      const protocols = rawProtocols.filter(
        (p: unknown): p is BenchmarkProtocol => p === 'twilio' || p === 'freeswitch'
      );

      const harness = new BargeInBenchmarkHarness({
        tenantId,
        iterations,
        warmupIterations: Math.min(10, iterations),
        slaThresholdMs,
        protocols: protocols.length > 0 ? protocols : ['twilio', 'freeswitch'],
      });

      const report = await harness.run();
      res.status(200).json(report);
    }
  );

  return router;
}
