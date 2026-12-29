import { Router, Request, Response } from 'express';
import { eq } from 'drizzle-orm';
import * as schema from '@customer-service/db/schema';
import type { DatabaseInstance } from '@customer-service/db';
import {
  TwimlAdapter,
  TelnyxAdapter,
  PlivoAdapter,
  VoiceCallSimulator,
  ResilientBuiltInAiProvider,
  WebRtcVoiceSandbox,
} from '@customer-service/core';

export function createTelephonyRouter(db: DatabaseInstance): Router {
  const router = Router();
  // Uses Built-In Qwen 2.5 Instruct (Apache 2.0) with automatic zero-downtime fail-safe
  const defaultSimulator = new VoiceCallSimulator(db, new ResilientBuiltInAiProvider());
  const webrtcSandbox = new WebRtcVoiceSandbox();

  // POST /api/v1/voice/inbound - Twilio Inbound Voice Webhook
  router.post('/inbound', async (req: Request, res: Response): Promise<void> => {
    const { CallSid, From, To } = req.body;
    const queryTenantId = req.query.tenantId as string;

    const callSid = CallSid || `call_${Date.now()}`;
    const fromNumber = From || '+15550000';
    const toNumber = To || '+15550100';

    let tenantId = queryTenantId;
    if (!tenantId) {
      const [settings] = await db
        .select()
        .from(schema.businessSettings)
        .where(eq(schema.businessSettings.fallbackPhone, toNumber));

      tenantId = settings?.tenantId || 'tenant_acme_hvac_001';
    }

    try {
      const result = await defaultSimulator.simulateCallStart({
        tenantId,
        fromNumber,
        toNumber,
      });

      res.setHeader('Content-Type', 'text/xml');
      res.send(result.twiml);
    } catch {
      res.setHeader('Content-Type', 'text/xml');
      res.send(
        TwimlAdapter.renderHangup({
          message: 'We are currently unable to process your call. Please try again later.',
        })
      );
    }
  });

  // POST /api/v1/voice/telnyx - Telnyx Call Control v2 Inbound Webhook
  router.post('/telnyx', async (req: Request, res: Response): Promise<void> => {
    const event = TelnyxAdapter.parseWebhook(req.body);
    const tenantId = (req.query.tenantId as string) || 'tenant_acme_hvac_001';

    try {
      const sim = await defaultSimulator.simulateCallStart({
        tenantId,
        fromNumber: event.from || '+15550000',
        toNumber: event.to || '+15550100',
      });

      const speakCommand = TelnyxAdapter.buildGatherUsingSpeakCommand({
        payloadText: sim.aiResponseText,
        voice: 'female',
        language: 'en-US',
      });

      res.status(200).json({
        provider: 'telnyx',
        callControlId: event.callControlId || sim.callSid,
        conversationId: sim.conversationId,
        action: 'gather_using_speak',
        command: speakCommand,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Telnyx webhook processing failed' });
    }
  });

  // POST /api/v1/voice/plivo - Plivo Inbound Voice Webhook (XML)
  router.post('/plivo', async (req: Request, res: Response): Promise<void> => {
    const event = PlivoAdapter.parseWebhook(req.body || {});
    const tenantId = (req.query.tenantId as string) || 'tenant_acme_hvac_001';

    try {
      const sim = await defaultSimulator.simulateCallStart({
        tenantId,
        fromNumber: event.from || '+15550000',
        toNumber: event.to || '+15550100',
      });

      const xml = PlivoAdapter.renderSpeakResponse({
        message: sim.aiResponseText,
        actionUrl: `/api/v1/voice/events?callSid=${encodeURIComponent(sim.callSid)}`,
      });

      res.setHeader('Content-Type', 'text/xml');
      res.send(xml);
    } catch {
      res.setHeader('Content-Type', 'text/xml');
      res.send(PlivoAdapter.renderHangup('We are unable to process your call right now.'));
    }
  });

  // POST /api/v1/voice/events - Twilio Speech Gather Webhook
  router.post('/events', async (req: Request, res: Response): Promise<void> => {
    const callSid = (req.query.callSid as string) || req.body?.CallSid;
    const speechResult = req.body?.SpeechResult || '';

    if (!callSid) {
      res.setHeader('Content-Type', 'text/xml');
      res.send(TwimlAdapter.renderHangup({ message: 'Call session error.' }));
      return;
    }

    const [callSession] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.callSid, callSid));

    if (!callSession) {
      res.setHeader('Content-Type', 'text/xml');
      res.send(TwimlAdapter.renderHangup({ message: 'Session expired.' }));
      return;
    }

    try {
      const result = await defaultSimulator.simulateCallerUtterance({
        tenantId: callSession.tenantId,
        callSid,
        utterance: speechResult || 'Hello?',
      });

      res.setHeader('Content-Type', 'text/xml');
      res.send(result.twiml);
    } catch {
      res.setHeader('Content-Type', 'text/xml');
      res.send(
        TwimlAdapter.renderHangup({
          message: 'An error occurred during call processing. Goodbye.',
        })
      );
    }
  });

  // POST /api/v1/voice/transfer-status - Twilio Dial Status Webhook
  router.post('/transfer-status', async (req: Request, res: Response): Promise<void> => {
    const callSid = (req.query.callSid as string) || req.body?.CallSid;
    const dialStatus = req.body?.DialCallStatus;

    if (!callSid) {
      res.setHeader('Content-Type', 'text/xml');
      res.send(TwimlAdapter.renderHangup({ message: 'Call completed.' }));
      return;
    }

    const [callSession] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.callSid, callSid));

    if (!callSession) {
      res.setHeader('Content-Type', 'text/xml');
      res.send(TwimlAdapter.renderHangup({ message: 'Goodbye.' }));
      return;
    }

    if (dialStatus === 'completed') {
      res.setHeader('Content-Type', 'text/xml');
      res.send('<Response><Hangup/></Response>');
      return;
    }

    const fallback = await defaultSimulator.simulateTransferFailure({
      tenantId: callSession.tenantId,
      callSid,
      failureReason: (dialStatus as 'busy' | 'no-answer' | 'timeout') || 'no-answer',
    });

    res.setHeader('Content-Type', 'text/xml');
    res.send(fallback.twiml);
  });

  // POST /api/v1/voice/webrtc/sessions - Create WebRTC voice sandbox session
  router.post('/webrtc/sessions', (req: Request, res: Response): void => {
    const tenantId = String(req.body?.tenantId || req.query.tenantId || 'tenant_demo_sandbox');
    const session = webrtcSandbox.createSession(tenantId);
    res.status(201).json(session);
  });

  // GET /api/v1/voice/webrtc/sessions/:sessionId - Inspect sandbox session
  router.get('/webrtc/sessions/:sessionId', (req: Request, res: Response): void => {
    const session = webrtcSandbox.getSession(String(req.params.sessionId));
    if (!session) {
      res.status(404).json({ error: 'WebRTC sandbox session not found' });
      return;
    }
    res.status(200).json(session);
  });

  // POST /api/v1/voice/webrtc/sessions/:sessionId/offer - Negotiate SDP offer/answer
  router.post('/webrtc/sessions/:sessionId/offer', (req: Request, res: Response): void => {
    try {
      const session = webrtcSandbox.negotiateOffer(
        String(req.params.sessionId),
        String(req.body?.sdp || '')
      );
      res.status(200).json(session);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg.includes('not found') ? 404 : 400).json({ error: msg });
    }
  });

  // POST /api/v1/voice/webrtc/sessions/:sessionId/barge-in - Simulate/measure caller barge-in
  router.post('/webrtc/sessions/:sessionId/barge-in', (req: Request, res: Response): void => {
    try {
      const result = webrtcSandbox.recordBargeIn(String(req.params.sessionId), {
        callerText: req.body?.callerText,
        simulatedLatencyMs: req.body?.simulatedLatencyMs,
      });
      res.status(200).json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg.includes('not found') ? 404 : 400).json({ error: msg });
    }
  });

  // DELETE /api/v1/voice/webrtc/sessions/:sessionId - Tear down sandbox session
  router.delete('/webrtc/sessions/:sessionId', (req: Request, res: Response): void => {
    const closed = webrtcSandbox.closeSession(String(req.params.sessionId));
    if (!closed) {
      res.status(404).json({ error: 'WebRTC sandbox session not found' });
      return;
    }
    res.status(200).json(closed);
  });

  return router;
}
