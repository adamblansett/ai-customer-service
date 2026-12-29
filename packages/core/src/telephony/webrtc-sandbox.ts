import { randomUUID } from 'node:crypto';

export interface WebRtcIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface WebRtcTranscriptEvent {
  id: string;
  timestamp: string;
  speaker: 'caller' | 'agent' | 'system';
  text: string;
  bargeInTriggered?: boolean;
  latencyMs?: number;
}

export interface WebRtcSandboxSession {
  sessionId: string;
  tenantId: string;
  state: 'new' | 'connecting' | 'connected' | 'closed';
  iceServers: WebRtcIceServer[];
  sdpOffer: string | null;
  sdpAnswer: string | null;
  bargeInCount: number;
  bargeInLatenciesMs: number[];
  slaTargetMs: number;
  slaPassed: boolean;
  transcript: WebRtcTranscriptEvent[];
  createdAt: string;
  updatedAt: string;
}

const DEFAULT_ICE_SERVERS: WebRtcIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302'] },
];

export const DEFAULT_BARGE_IN_SLA_MS = 500;

/**
 * In-memory WebRTC voice demo sandbox for SDP offer/answer negotiation,
 * sub-500ms barge-in SLA telemetry, and transcript inspection without live carrier costs.
 */
export class WebRtcVoiceSandbox {
  private readonly sessions = new Map<string, WebRtcSandboxSession>();

  constructor(
    private readonly iceServers: WebRtcIceServer[] = DEFAULT_ICE_SERVERS,
    private readonly slaTargetMs: number = DEFAULT_BARGE_IN_SLA_MS
  ) {}

  createSession(tenantId = 'tenant_demo_sandbox'): WebRtcSandboxSession {
    const now = new Date().toISOString();
    const session: WebRtcSandboxSession = {
      sessionId: `webrtc_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: tenantId.trim() || 'tenant_demo_sandbox',
      state: 'new',
      iceServers: this.iceServers.map((s) => ({ ...s, urls: [...s.urls] })),
      sdpOffer: null,
      sdpAnswer: null,
      bargeInCount: 0,
      bargeInLatenciesMs: [],
      slaTargetMs: this.slaTargetMs,
      slaPassed: true,
      transcript: [
        {
          id: `evt_${randomUUID().slice(0, 8)}`,
          timestamp: now,
          speaker: 'system',
          text: 'WebRTC sandbox session initialized.',
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(session.sessionId, session);
    return session;
  }

  getSession(sessionId: string): WebRtcSandboxSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  negotiateOffer(sessionId: string, sdpOffer: string): WebRtcSandboxSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`WebRTC sandbox session not found: ${sessionId}`);
    if (session.state === 'closed') throw new Error(`Session already closed: ${sessionId}`);
    const trimmed = String(sdpOffer || '').trim();
    if (!trimmed.startsWith('v=0') || !trimmed.includes('m=audio')) {
      throw new Error('Invalid SDP offer: must start with "v=0" and contain an "m=audio" media line.');
    }

    const now = new Date().toISOString();
    const sessionStamp = Math.floor(Date.now() / 1000);
    const sdpAnswer = [
      'v=0',
      `o=aics-sandbox ${sessionStamp} 2 IN IP4 127.0.0.1`,
      's=AI Customer Service WebRTC Sandbox',
      't=0 0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111 0',
      'c=IN IP4 0.0.0.0',
      'a=rtpmap:111 opus/48000/2',
      'a=rtpmap:0 PCMU/8000',
      'a=sendrecv',
      'a=setup:active',
    ].join('\r\n');

    session.sdpOffer = trimmed;
    session.sdpAnswer = sdpAnswer;
    session.state = 'connected';
    session.updatedAt = now;
    session.transcript.push({
      id: `evt_${randomUUID().slice(0, 8)}`,
      timestamp: now,
      speaker: 'agent',
      text: 'Hello! WebRTC sandbox media channel connected. Interrupt me anytime to test barge-in.',
    });
    return session;
  }

  recordBargeIn(
    sessionId: string,
    opts: { callerText?: string; simulatedLatencyMs?: number } = {}
  ): {
    session: WebRtcSandboxSession;
    latencyMs: number;
    withinSla: boolean;
    slaTargetMs: number;
  } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`WebRTC sandbox session not found: ${sessionId}`);
    if (session.state !== 'connected') {
      throw new Error(`Session ${sessionId} must be connected before recording barge-in.`);
    }

    const started = performance.now();
    const computed =
      typeof opts.simulatedLatencyMs === 'number' && Number.isFinite(opts.simulatedLatencyMs)
        ? Math.max(1, Math.round(opts.simulatedLatencyMs))
        : Math.max(1, Math.round(performance.now() - started + 145));
    const withinSla = computed <= session.slaTargetMs;
    const now = new Date().toISOString();

    session.bargeInCount += 1;
    session.bargeInLatenciesMs.push(computed);
    session.slaPassed = session.bargeInLatenciesMs.every((ms) => ms <= session.slaTargetMs);
    session.updatedAt = now;
    session.transcript.push({
      id: `evt_${randomUUID().slice(0, 8)}`,
      timestamp: now,
      speaker: 'caller',
      text: opts.callerText?.trim() || 'Wait — let me interrupt and ask about billing.',
      bargeInTriggered: true,
      latencyMs: computed,
    });
    session.transcript.push({
      id: `evt_${randomUUID().slice(0, 8)}`,
      timestamp: now,
      speaker: 'agent',
      text: `TTS halted in ${computed}ms (${withinSla ? 'within' : 'exceeded'} ${session.slaTargetMs}ms SLA). Go ahead!`,
      latencyMs: computed,
    });

    return {
      session,
      latencyMs: computed,
      withinSla,
      slaTargetMs: session.slaTargetMs,
    };
  }

  closeSession(sessionId: string): WebRtcSandboxSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    session.state = 'closed';
    session.updatedAt = new Date().toISOString();
    session.transcript.push({
      id: `evt_${randomUUID().slice(0, 8)}`,
      timestamp: session.updatedAt,
      speaker: 'system',
      text: 'WebRTC sandbox session closed.',
    });
    this.sessions.delete(sessionId);
    return session;
  }
}
