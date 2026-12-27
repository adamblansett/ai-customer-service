import crypto from 'node:crypto';
import { SsrfGuard, SsrfViolationError } from '../security/ssrf-guard.js';
import { redactSensitiveData } from '../security/redaction.js';

export type CrmWebhookPresetId = 'hubspot' | 'salesforce' | 'zendesk' | 'generic';

export type CrmWebhookEventType =
  | 'call.completed'
  | 'callback.requested'
  | 'ticket.created'
  | 'escalation.triggered'
  | 'csat.submitted';

export type CrmPriority = 'urgent' | 'high' | 'normal' | 'low';

export interface CrmRetryPolicy {
  maxAttempts: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  retryableStatusCodes: number[];
}

export interface CrmWebhookPresetDefinition {
  id: CrmWebhookPresetId;
  displayName: string;
  description: string;
  defaultMethod: 'POST';
  contentType: 'application/json';
  signatureHeader: string;
  timestampHeader: string;
  idempotencyHeader: 'Idempotency-Key';
  signatureAlgorithm: 'hmac-sha256-base64' | 'hmac-sha256-hex';
  defaultEndpointTemplate: string;
  supportedEvents: CrmWebhookEventType[];
  retryPolicy: CrmRetryPolicy;
}

export const CRM_WEBHOOK_PRESETS: Record<CrmWebhookPresetId, CrmWebhookPresetDefinition> = {
  hubspot: {
    id: 'hubspot',
    displayName: 'HubSpot CRM v3 Tickets Webhook',
    description:
      'Formats call escalations and tickets for HubSpot CRM v3 Objects API with HubSpot v3 HMAC-SHA256 request signing.',
    defaultMethod: 'POST',
    contentType: 'application/json',
    signatureHeader: 'X-HubSpot-Signature-v3',
    timestampHeader: 'X-HubSpot-Request-Timestamp',
    idempotencyHeader: 'Idempotency-Key',
    signatureAlgorithm: 'hmac-sha256-base64',
    defaultEndpointTemplate: 'https://api.hubapi.com/crm/v3/objects/tickets',
    supportedEvents: [
      'call.completed',
      'callback.requested',
      'ticket.created',
      'escalation.triggered',
      'csat.submitted',
    ],
    retryPolicy: {
      maxAttempts: 3,
      initialBackoffMs: 250,
      maxBackoffMs: 4000,
      retryableStatusCodes: [408, 429, 500, 502, 503, 504],
    },
  },
  salesforce: {
    id: 'salesforce',
    displayName: 'Salesforce Case & Platform Event Webhook',
    description:
      'Maps AI contact-center events to Salesforce sObject Case records with timestamped HMAC-SHA256 signing.',
    defaultMethod: 'POST',
    contentType: 'application/json',
    signatureHeader: 'X-Salesforce-Signature',
    timestampHeader: 'X-Webhook-Timestamp',
    idempotencyHeader: 'Idempotency-Key',
    signatureAlgorithm: 'hmac-sha256-hex',
    defaultEndpointTemplate:
      'https://<instance>.my.salesforce.com/services/data/v59.0/sobjects/Case',
    supportedEvents: [
      'call.completed',
      'callback.requested',
      'ticket.created',
      'escalation.triggered',
      'csat.submitted',
    ],
    retryPolicy: {
      maxAttempts: 3,
      initialBackoffMs: 250,
      maxBackoffMs: 4000,
      retryableStatusCodes: [408, 429, 500, 502, 503, 504],
    },
  },
  zendesk: {
    id: 'zendesk',
    displayName: 'Zendesk Support Tickets v2 Webhook',
    description:
      'Maps customer escalations and call summaries to Zendesk Support Tickets API v2 with Zendesk HMAC-SHA256 base64 signing.',
    defaultMethod: 'POST',
    contentType: 'application/json',
    signatureHeader: 'X-Zendesk-Webhook-Signature',
    timestampHeader: 'X-Zendesk-Webhook-Signature-Timestamp',
    idempotencyHeader: 'Idempotency-Key',
    signatureAlgorithm: 'hmac-sha256-base64',
    defaultEndpointTemplate: 'https://<subdomain>.zendesk.com/api/v2/tickets.json',
    supportedEvents: [
      'call.completed',
      'callback.requested',
      'ticket.created',
      'escalation.triggered',
      'csat.submitted',
    ],
    retryPolicy: {
      maxAttempts: 3,
      initialBackoffMs: 250,
      maxBackoffMs: 4000,
      retryableStatusCodes: [408, 429, 500, 502, 503, 504],
    },
  },
  generic: {
    id: 'generic',
    displayName: 'Generic Signed Webhook (Zapier / Make / Custom)',
    description:
      'Delivers a canonical versioned JSON event envelope with timestamped HMAC-SHA256 signature and idempotency headers.',
    defaultMethod: 'POST',
    contentType: 'application/json',
    signatureHeader: 'X-Customer-Service-Signature',
    timestampHeader: 'X-Webhook-Timestamp',
    idempotencyHeader: 'Idempotency-Key',
    signatureAlgorithm: 'hmac-sha256-hex',
    defaultEndpointTemplate: 'https://hooks.example.com/webhooks/customer-service',
    supportedEvents: [
      'call.completed',
      'callback.requested',
      'ticket.created',
      'escalation.triggered',
      'csat.submitted',
    ],
    retryPolicy: {
      maxAttempts: 3,
      initialBackoffMs: 250,
      maxBackoffMs: 4000,
      retryableStatusCodes: [408, 429, 500, 502, 503, 504],
    },
  },
};

export interface CrmWebhookCustomerInfo {
  name?: string;
  phone?: string;
  email?: string;
  externalId?: string;
}

export interface CrmWebhookEventInput {
  eventId?: string;
  tenantId: string;
  eventType: CrmWebhookEventType;
  occurredAt?: string;
  subject?: string;
  summary: string;
  transcript?: string;
  reason?: string;
  priority?: CrmPriority;
  status?: string;
  callSid?: string;
  conversationId?: string;
  channel?: 'voice' | 'sms' | 'chat' | 'email' | 'whatsapp';
  sentimentScore?: number;
  csatScore?: number;
  tags?: string[];
  customer: CrmWebhookCustomerInfo;
  metadata?: Record<string, unknown>;
}

export interface CrmWebhookPresetConfig {
  preset: CrmWebhookPresetId;
  endpointUrl: string;
  signingSecret?: string;
  apiKey?: string;
  /** Redact credit cards, SSNs, tokens, API keys, and sensitive metadata before dispatch (default: true). */
  redactPii?: boolean;
  /** Also mask structured contact email/phone identifiers and free-text emails (default: false). */
  maskContactIdentifiers?: boolean;
  /** Require HTTPS scheme on endpointUrl (default: true). */
  requireHttps?: boolean;
  timeoutMs?: number;
  retryPolicy?: Partial<CrmRetryPolicy>;
  customHeaders?: Record<string, string>;
}

export interface BuiltCrmWebhookRequest {
  preset: CrmWebhookPresetId;
  method: 'POST';
  url: string;
  headers: Record<string, string>;
  body: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  timestamp: string;
  signatureHeaderName: string;
  signature?: string;
  redactedFieldsCount: number;
}

export interface SignatureVerificationResult {
  valid: boolean;
  preset: CrmWebhookPresetId;
  reason?:
    | 'missing_secret'
    | 'missing_signature'
    | 'invalid_timestamp'
    | 'timestamp_expired'
    | 'signature_mismatch';
}

export interface CrmWebhookDeliveryResult {
  success: boolean;
  preset: CrmWebhookPresetId;
  endpointUrl: string;
  statusCode?: number;
  attempts: number;
  idempotencyKey: string;
  signatureHeaderName: string;
  signature?: string;
  redactedFieldsCount: number;
  responseBody?: string;
  error?: string;
  dispatchedAt: string;
}

const FREE_TEXT_EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const FREE_TEXT_PHONE_REGEX = /\b(?:\+?1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)\d{3}[-.\s]?\d{4}\b/g;
const SENSITIVE_METADATA_KEY_PATTERN =
  /(password|passwd|secret|token|apikey|api_key|credential|ssn|social_security|card|pan|cvv|cvc|pin|auth)/i;

/**
 * Validates that a CRM webhook target URL is safe against SSRF (blocks private RFC1918 IPs,
 * loopback, link-local/cloud metadata 169.254.169.254, IPv6 private/mapped ranges, internal
 * hostnames, embedded credentials, and non-HTTPS schemes when requireHttps is true).
 */
export function validateCrmWebhookUrl(
  rawUrl: string,
  options?: { requireHttps?: boolean }
): URL {
  const parsed = SsrfGuard.assertSafeExternalUrl(rawUrl);

  if (parsed.username || parsed.password) {
    throw new SsrfViolationError(
      'SSRFBlocked: Embedded URL credentials (userinfo) are forbidden in CRM webhook URLs.'
    );
  }

  const requireHttps = options?.requireHttps ?? true;
  if (requireHttps && parsed.protocol !== 'https:') {
    throw new SsrfViolationError(
      `SSRFBlocked: CRM webhook URLs must use https: protocol (received '${parsed.protocol}').`
    );
  }

  return parsed;
}

function maskEmail(email: string): string {
  const atIdx = email.indexOf('@');
  if (atIdx <= 1) return '[REDACTED_EMAIL]';
  return `${email[0]}***${email.slice(atIdx)}`;
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return '[REDACTED_PHONE]';
  return `***-***-${digits.slice(-4)}`;
}

function scrubFreeText(
  input: string,
  maskContactIdentifiers: boolean
): { value: string; changed: boolean } {
  let out = redactSensitiveData(input);
  if (maskContactIdentifiers) {
    out = out
      .replace(FREE_TEXT_EMAIL_REGEX, '[REDACTED_EMAIL]')
      .replace(FREE_TEXT_PHONE_REGEX, '[REDACTED_PHONE]');
  }
  return { value: out, changed: out !== input };
}

function scrubMetadataValue(
  value: unknown,
  maskContactIdentifiers: boolean,
  counter: { count: number }
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const res = scrubFreeText(value, maskContactIdentifiers);
    if (res.changed) counter.count++;
    return res.value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubMetadataValue(item, maskContactIdentifiers, counter));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_METADATA_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
        counter.count++;
      } else {
        out[key] = scrubMetadataValue(val, maskContactIdentifiers, counter);
      }
    }
    return out;
  }
  return value;
}

/**
 * Redacts PII & secret material from a CrmWebhookEventInput before mapping and signing.
 */
export function redactCrmWebhookEvent(
  event: CrmWebhookEventInput,
  options?: { redactPii?: boolean; maskContactIdentifiers?: boolean }
): { event: CrmWebhookEventInput; redactedFieldsCount: number } {
  const redactPii = options?.redactPii ?? true;
  const maskContacts = options?.maskContactIdentifiers ?? false;

  if (!redactPii) {
    return { event: { ...event, customer: { ...event.customer } }, redactedFieldsCount: 0 };
  }

  const counter = { count: 0 };

  const cleanField = (val?: string): string | undefined => {
    if (val === undefined) return undefined;
    const res = scrubFreeText(val, maskContacts);
    if (res.changed) counter.count++;
    return res.value;
  };

  const customer: CrmWebhookCustomerInfo = { ...event.customer };
  if (customer.name) {
    customer.name = cleanField(customer.name);
  }
  if (customer.email) {
    if (maskContacts) {
      customer.email = maskEmail(customer.email);
      counter.count++;
    } else {
      customer.email = cleanField(customer.email);
    }
  }
  if (customer.phone) {
    if (maskContacts) {
      customer.phone = maskPhone(customer.phone);
      counter.count++;
    } else {
      customer.phone = cleanField(customer.phone);
    }
  }

  const sanitized: CrmWebhookEventInput = {
    ...event,
    subject: cleanField(event.subject),
    summary: cleanField(event.summary) ?? '',
    transcript: cleanField(event.transcript),
    reason: cleanField(event.reason),
    customer,
    metadata: event.metadata
      ? (scrubMetadataValue(event.metadata, maskContacts, counter) as Record<string, unknown>)
      : undefined,
  };

  return { event: sanitized, redactedFieldsCount: counter.count };
}

function toHubspotPriority(priority?: CrmPriority): 'HIGH' | 'MEDIUM' | 'LOW' {
  if (priority === 'urgent' || priority === 'high') return 'HIGH';
  if (priority === 'low') return 'LOW';
  return 'MEDIUM';
}

function toSalesforcePriority(priority?: CrmPriority): 'High' | 'Medium' | 'Low' {
  if (priority === 'urgent' || priority === 'high') return 'High';
  if (priority === 'low') return 'Low';
  return 'Medium';
}

function toSalesforceOrigin(channel?: CrmWebhookEventInput['channel']): string {
  switch (channel) {
    case 'email':
      return 'Email';
    case 'chat':
    case 'sms':
    case 'whatsapp':
      return 'Web';
    case 'voice':
    default:
      return 'Phone';
  }
}

function toZendeskTicketType(
  eventType: CrmWebhookEventType
): 'incident' | 'problem' | 'question' | 'task' {
  if (eventType === 'escalation.triggered') return 'incident';
  if (eventType === 'callback.requested') return 'task';
  if (eventType === 'ticket.created') return 'problem';
  return 'question';
}

/**
 * Maps a canonical CrmWebhookEventInput into a provider-specific CRM webhook JSON payload.
 */
export function mapCrmWebhookPayload(
  preset: CrmWebhookPresetId,
  event: CrmWebhookEventInput
): Record<string, unknown> {
  const occurredAt = event.occurredAt || new Date().toISOString();
  const priority: CrmPriority = event.priority || 'high';
  const callerLabel = event.customer.phone || event.customer.email || event.customer.name || 'Caller';
  const subject = event.subject || `[${event.eventType}] Customer Support: ${callerLabel}`;

  const bodyLines = [
    `Event: ${event.eventType}`,
    `Summary: ${event.summary}`,
    event.reason ? `Reason: ${event.reason}` : null,
    event.transcript ? `Transcript: ${event.transcript}` : null,
    event.callSid ? `Call SID: ${event.callSid}` : null,
    event.conversationId ? `Conversation ID: ${event.conversationId}` : null,
    event.sentimentScore !== undefined ? `Sentiment Score: ${event.sentimentScore}` : null,
    event.csatScore !== undefined ? `CSAT Score: ${event.csatScore}/5` : null,
    `Occurred At: ${occurredAt}`,
  ].filter(Boolean);

  const composedBody = bodyLines.join('\n');

  switch (preset) {
    case 'hubspot':
      return {
        properties: {
          hs_pipeline: '0',
          hs_pipeline_stage: '1',
          hs_ticket_priority: toHubspotPriority(priority),
          subject,
          content: composedBody,
          source_type: (event.channel || 'voice').toUpperCase(),
          ...(event.customer.phone ? { customer_phone: event.customer.phone } : {}),
          ...(event.customer.email ? { customer_email: event.customer.email } : {}),
          ...(event.customer.name ? { customer_name: event.customer.name } : {}),
          ai_tenant_id: event.tenantId,
          ai_event_type: event.eventType,
          ...(event.callSid ? { ai_call_sid: event.callSid } : {}),
          ...(event.conversationId ? { ai_conversation_id: event.conversationId } : {}),
          ...(event.sentimentScore !== undefined ? { ai_sentiment_score: event.sentimentScore } : {}),
          ...(event.csatScore !== undefined ? { ai_csat_score: event.csatScore } : {}),
        },
      };

    case 'salesforce':
      return {
        Subject: subject,
        Description: composedBody,
        Priority: toSalesforcePriority(priority),
        Status: event.status || 'New',
        Origin: toSalesforceOrigin(event.channel),
        Type: event.eventType === 'escalation.triggered' ? 'Escalation' : 'Support',
        ...(event.customer.phone ? { SuppliedPhone: event.customer.phone } : {}),
        ...(event.customer.email ? { SuppliedEmail: event.customer.email } : {}),
        ...(event.customer.name ? { SuppliedName: event.customer.name } : {}),
        ...(event.callSid ? { External_Call_Id__c: event.callSid } : {}),
        ...(event.conversationId ? { Conversation_Id__c: event.conversationId } : {}),
        Tenant_Id__c: event.tenantId,
        Event_Type__c: event.eventType,
        ...(event.sentimentScore !== undefined ? { Sentiment_Score__c: event.sentimentScore } : {}),
      };

    case 'zendesk': {
      const tags = Array.from(
        new Set(['ai-customer-service', event.eventType, event.channel || 'voice', ...(event.tags || [])])
      );
      const requester =
        event.customer.name || event.customer.email || event.customer.phone
          ? {
              ...(event.customer.name ? { name: event.customer.name } : {}),
              ...(event.customer.email ? { email: event.customer.email } : {}),
              ...(event.customer.phone ? { phone: event.customer.phone } : {}),
            }
          : undefined;

      return {
        ticket: {
          subject,
          comment: {
            body: composedBody,
            public: false,
          },
          priority,
          type: toZendeskTicketType(event.eventType),
          status: event.status || 'new',
          external_id: event.eventId || event.callSid || event.conversationId || undefined,
          tags,
          ...(requester ? { requester } : {}),
          custom_fields: [
            { id: 'tenant_id', value: event.tenantId },
            { id: 'event_type', value: event.eventType },
            ...(event.callSid ? [{ id: 'call_sid', value: event.callSid }] : []),
            ...(event.csatScore !== undefined ? [{ id: 'csat_score', value: event.csatScore }] : []),
          ],
        },
      };
    }

    case 'generic':
    default:
      return {
        id: event.eventId || `whevt_${crypto.randomUUID()}`,
        apiVersion: '2026-01',
        source: 'ai-customer-service',
        event: event.eventType,
        tenantId: event.tenantId,
        occurredAt,
        data: {
          subject,
          summary: event.summary,
          reason: event.reason,
          transcript: event.transcript,
          priority,
          status: event.status || 'open',
          channel: event.channel || 'voice',
          callSid: event.callSid,
          conversationId: event.conversationId,
          sentimentScore: event.sentimentScore,
          csatScore: event.csatScore,
          tags: event.tags || [],
          customer: event.customer,
          metadata: event.metadata || {},
        },
      };
  }
}

/**
 * Generates a deterministic idempotency key so webhook retries deduplicate safely downstream.
 */
export function generateIdempotencyKey(
  preset: CrmWebhookPresetId,
  event: CrmWebhookEventInput
): string {
  if (event.eventId) {
    return `wh_${preset}_${event.tenantId}_${event.eventId}`;
  }
  const digest = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        preset,
        tenantId: event.tenantId,
        eventType: event.eventType,
        callSid: event.callSid || '',
        conversationId: event.conversationId || '',
        occurredAt: event.occurredAt || '',
        summary: event.summary,
      })
    )
    .digest('hex')
    .slice(0, 24);
  return `wh_${preset}_${event.tenantId}_${digest}`;
}

export interface SignPresetParams {
  preset: CrmWebhookPresetId;
  secret: string;
  body: string;
  url: string;
  method?: string;
  timestampMs?: number;
}

export interface SignedPresetHeaders {
  signatureHeaderName: string;
  signature: string;
  timestampHeaderName: string;
  timestamp: string;
}

/**
 * Computes preset-native HMAC-SHA256 webhook signature and timestamp headers.
 * - HubSpot v3: HMAC-SHA256 base64 over `${METHOD}${url}${body}${timestampMs}`
 * - Zendesk: HMAC-SHA256 base64 over `${timestampIso}${body}`
 * - Salesforce / Generic: `sha256=${HMAC-SHA256 hex}` over `${timestampSec}.${body}`
 */
export function signCrmWebhookRequest(params: SignPresetParams): SignedPresetHeaders {
  const def = CRM_WEBHOOK_PRESETS[params.preset];
  const nowMs = params.timestampMs ?? Date.now();
  const method = (params.method || 'POST').toUpperCase();

  if (params.preset === 'hubspot') {
    const tsMs = String(Math.floor(nowMs));
    const canonical = `${method}${params.url}${params.body}${tsMs}`;
    const signature = crypto
      .createHmac('sha256', params.secret)
      .update(canonical, 'utf8')
      .digest('base64');
    return {
      signatureHeaderName: def.signatureHeader,
      signature,
      timestampHeaderName: def.timestampHeader,
      timestamp: tsMs,
    };
  }

  if (params.preset === 'zendesk') {
    const tsIso = new Date(nowMs).toISOString();
    const canonical = `${tsIso}${params.body}`;
    const signature = crypto
      .createHmac('sha256', params.secret)
      .update(canonical, 'utf8')
      .digest('base64');
    return {
      signatureHeaderName: def.signatureHeader,
      signature,
      timestampHeaderName: def.timestampHeader,
      timestamp: tsIso,
    };
  }

  const tsSec = String(Math.floor(nowMs / 1000));
  const canonical = `${tsSec}.${params.body}`;
  const hex = crypto.createHmac('sha256', params.secret).update(canonical, 'utf8').digest('hex');
  return {
    signatureHeaderName: def.signatureHeader,
    signature: `sha256=${hex}`,
    timestampHeaderName: def.timestampHeader,
    timestamp: tsSec,
  };
}

export interface VerifyPresetSignatureParams {
  preset: CrmWebhookPresetId;
  secret: string;
  body: string;
  url: string;
  method?: string;
  providedSignature?: string;
  providedTimestamp?: string;
  nowMs?: number;
  /** Maximum allowed clock skew / replay window in seconds (default: 300). */
  maxTimestampAgeSeconds?: number;
}

/**
 * Verifies a CRM webhook preset signature in constant time with timestamp replay protection.
 */
export function verifyCrmWebhookSignature(
  params: VerifyPresetSignatureParams
): SignatureVerificationResult {
  if (!params.secret) {
    return { valid: false, preset: params.preset, reason: 'missing_secret' };
  }
  if (!params.providedSignature) {
    return { valid: false, preset: params.preset, reason: 'missing_signature' };
  }
  if (!params.providedTimestamp) {
    return { valid: false, preset: params.preset, reason: 'invalid_timestamp' };
  }

  let parsedTsMs: number;
  if (params.preset === 'hubspot') {
    if (!/^\d+$/.test(params.providedTimestamp)) {
      return { valid: false, preset: params.preset, reason: 'invalid_timestamp' };
    }
    parsedTsMs = Number(params.providedTimestamp);
  } else if (params.preset === 'zendesk') {
    parsedTsMs = Date.parse(params.providedTimestamp);
  } else {
    if (!/^\d+$/.test(params.providedTimestamp)) {
      return { valid: false, preset: params.preset, reason: 'invalid_timestamp' };
    }
    parsedTsMs = Number(params.providedTimestamp) * 1000;
  }

  if (!Number.isFinite(parsedTsMs)) {
    return { valid: false, preset: params.preset, reason: 'invalid_timestamp' };
  }

  const nowMs = params.nowMs ?? Date.now();
  const maxAgeMs = (params.maxTimestampAgeSeconds ?? 300) * 1000;
  if (Math.abs(nowMs - parsedTsMs) > maxAgeMs) {
    return { valid: false, preset: params.preset, reason: 'timestamp_expired' };
  }

  const expected = signCrmWebhookRequest({
    preset: params.preset,
    secret: params.secret,
    body: params.body,
    url: params.url,
    method: params.method,
    timestampMs: parsedTsMs,
  }).signature;

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(params.providedSignature, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return { valid: false, preset: params.preset, reason: 'signature_mismatch' };
  }

  const matches = crypto.timingSafeEqual(expectedBuf, providedBuf);
  return matches
    ? { valid: true, preset: params.preset }
    : { valid: false, preset: params.preset, reason: 'signature_mismatch' };
}

/**
 * Builds a validated, PII-redacted, idempotent, HMAC-signed CRM webhook HTTP request.
 */
export function buildCrmWebhookRequest(
  config: CrmWebhookPresetConfig,
  event: CrmWebhookEventInput,
  options?: { attempt?: number; nowMs?: number }
): BuiltCrmWebhookRequest {
  const def = CRM_WEBHOOK_PRESETS[config.preset];
  if (!def) {
    throw new Error(`Unsupported CRM webhook preset: ${String(config.preset)}`);
  }

  // Enforce SSRF & HTTPS safety before building or signing anything
  const validatedUrl = validateCrmWebhookUrl(config.endpointUrl, {
    requireHttps: config.requireHttps ?? true,
  });

  const { event: cleanEvent, redactedFieldsCount } = redactCrmWebhookEvent(event, {
    redactPii: config.redactPii ?? true,
    maskContactIdentifiers: config.maskContactIdentifiers ?? false,
  });

  const payload = mapCrmWebhookPayload(config.preset, cleanEvent);
  const body = JSON.stringify(payload);
  const idempotencyKey = generateIdempotencyKey(config.preset, cleanEvent);
  const maxAttempts = config.retryPolicy?.maxAttempts ?? def.retryPolicy.maxAttempts;
  const attempt = Math.max(1, options?.attempt ?? 1);
  const nowMs = options?.nowMs ?? Date.now();

  const headers: Record<string, string> = {
    'Content-Type': def.contentType,
    'User-Agent': 'CustomerService-CrmPresetDispatcher/1.0',
    'Idempotency-Key': idempotencyKey,
    'X-Webhook-Idempotency-Key': idempotencyKey,
    'X-Webhook-Preset': config.preset,
    'X-Webhook-Event': cleanEvent.eventType,
    'X-Webhook-Delivery-Attempt': String(attempt),
    'X-Webhook-Max-Retries': String(maxAttempts),
    ...(config.customHeaders || {}),
  };

  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }

  let signature: string | undefined;
  let timestamp: string;

  if (config.signingSecret) {
    const signed = signCrmWebhookRequest({
      preset: config.preset,
      secret: config.signingSecret,
      body,
      url: validatedUrl.toString(),
      method: def.defaultMethod,
      timestampMs: nowMs,
    });
    headers[signed.signatureHeaderName] = signed.signature;
    headers[signed.timestampHeaderName] = signed.timestamp;
    signature = signed.signature;
    timestamp = signed.timestamp;
  } else {
    timestamp =
      config.preset === 'hubspot'
        ? String(Math.floor(nowMs))
        : config.preset === 'zendesk'
          ? new Date(nowMs).toISOString()
          : String(Math.floor(nowMs / 1000));
    headers[def.timestampHeader] = timestamp;
  }

  return {
    preset: config.preset,
    method: def.defaultMethod,
    url: validatedUrl.toString(),
    headers,
    body,
    payload,
    idempotencyKey,
    timestamp,
    signatureHeaderName: def.signatureHeader,
    signature,
    redactedFieldsCount,
  };
}

export interface CrmPresetDispatchOptions {
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

/**
 * Lists all built-in CRM webhook preset descriptors.
 */
export function listCrmWebhookPresets(): CrmWebhookPresetDefinition[] {
  return Object.values(CRM_WEBHOOK_PRESETS);
}

/**
 * SSRF-hardened, idempotent, retry-capable CRM webhook preset dispatcher.
 */
export class CrmWebhookPresetDispatcher {
  public static async dispatch(
    config: CrmWebhookPresetConfig,
    event: CrmWebhookEventInput,
    options?: CrmPresetDispatchOptions
  ): Promise<CrmWebhookDeliveryResult> {
    const def = CRM_WEBHOOK_PRESETS[config.preset];
    if (!def) {
      throw new Error(`Unsupported CRM webhook preset: ${String(config.preset)}`);
    }

    // Fail fast on SSRF violations before attempting any outbound network request
    validateCrmWebhookUrl(config.endpointUrl, {
      requireHttps: config.requireHttps ?? true,
    });

    const retryPolicy: CrmRetryPolicy = {
      ...def.retryPolicy,
      ...(config.retryPolicy || {}),
    };
    const maxAttempts = Math.max(1, retryPolicy.maxAttempts);
    const fetchFn = options?.fetchFn || fetch;
    const sleepFn =
      options?.sleepFn ||
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const nowFn = options?.nowFn || (() => Date.now());

    let lastStatusCode: number | undefined;
    let lastResponseBody: string | undefined;
    let lastError: string | undefined;
    let lastBuilt: BuiltCrmWebhookRequest | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const built = buildCrmWebhookRequest(config, event, {
        attempt,
        nowMs: nowFn(),
      });
      lastBuilt = built;

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? 8000);

      try {
        const res = await fetchFn(built.url, {
          method: built.method,
          headers: built.headers,
          body: built.body,
          signal: controller.signal,
        });
        const responseText = await res.text();
        lastStatusCode = res.status;
        lastResponseBody = responseText;

        if (res.ok) {
          return {
            success: true,
            preset: config.preset,
            endpointUrl: built.url,
            statusCode: res.status,
            attempts: attempt,
            idempotencyKey: built.idempotencyKey,
            signatureHeaderName: built.signatureHeaderName,
            signature: built.signature,
            redactedFieldsCount: built.redactedFieldsCount,
            responseBody: responseText,
            dispatchedAt: new Date(nowFn()).toISOString(),
          };
        }

        const isRetryable = retryPolicy.retryableStatusCodes.includes(res.status);
        if (!isRetryable || attempt === maxAttempts) {
          return {
            success: false,
            preset: config.preset,
            endpointUrl: built.url,
            statusCode: res.status,
            attempts: attempt,
            idempotencyKey: built.idempotencyKey,
            signatureHeaderName: built.signatureHeaderName,
            signature: built.signature,
            redactedFieldsCount: built.redactedFieldsCount,
            responseBody: responseText,
            error: `HTTP ${res.status} from ${config.preset} webhook endpoint`,
            dispatchedAt: new Date(nowFn()).toISOString(),
          };
        }

        const backoffMs = Math.min(
          retryPolicy.maxBackoffMs,
          retryPolicy.initialBackoffMs * Math.pow(2, attempt - 1)
        );
        await sleepFn(backoffMs);
      } catch (err: any) {
        lastError = err?.message || 'Network error during CRM webhook preset dispatch';
        if (attempt === maxAttempts) {
          return {
            success: false,
            preset: config.preset,
            endpointUrl: built.url,
            attempts: attempt,
            idempotencyKey: built.idempotencyKey,
            signatureHeaderName: built.signatureHeaderName,
            signature: built.signature,
            redactedFieldsCount: built.redactedFieldsCount,
            error: lastError,
            dispatchedAt: new Date(nowFn()).toISOString(),
          };
        }
        const backoffMs = Math.min(
          retryPolicy.maxBackoffMs,
          retryPolicy.initialBackoffMs * Math.pow(2, attempt - 1)
        );
        await sleepFn(backoffMs);
      } finally {
        clearTimeout(timeout);
      }
    }

    return {
      success: false,
      preset: config.preset,
      endpointUrl: lastBuilt?.url || config.endpointUrl,
      statusCode: lastStatusCode,
      attempts: maxAttempts,
      idempotencyKey: lastBuilt?.idempotencyKey || '',
      signatureHeaderName: def.signatureHeader,
      signature: lastBuilt?.signature,
      redactedFieldsCount: lastBuilt?.redactedFieldsCount || 0,
      responseBody: lastResponseBody,
      error: lastError || 'CRM webhook dispatch failed',
      dispatchedAt: new Date(nowFn()).toISOString(),
    };
  }
}
