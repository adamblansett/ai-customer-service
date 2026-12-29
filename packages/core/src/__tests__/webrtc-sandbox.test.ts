import { describe, it, expect } from 'vitest';
import { WebRtcVoiceSandbox } from '../telephony/webrtc-sandbox.js';

describe('WebRtcVoiceSandbox', () => {
  it('manages session lifecycle, SDP negotiation, sub-500ms barge-in SLA, and teardown', () => {
    const sandbox = new WebRtcVoiceSandbox();
    const session = sandbox.createSession('tenant_acme');
    expect(session.state).toBe('new');
    expect(session.iceServers.length).toBeGreaterThan(0);

    expect(() => sandbox.negotiateOffer(session.sessionId, 'bad-sdp')).toThrow(/Invalid SDP offer/);

    const connected = sandbox.negotiateOffer(
      session.sessionId,
      'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'
    );
    expect(connected.state).toBe('connected');
    expect(connected.sdpAnswer).toContain('m=audio');

    const fast = sandbox.recordBargeIn(session.sessionId, {
      callerText: 'Pause please',
      simulatedLatencyMs: 210,
    });
    expect(fast.withinSla).toBe(true);
    expect(fast.session.bargeInCount).toBe(1);
    expect(fast.session.slaPassed).toBe(true);

    const slow = sandbox.recordBargeIn(session.sessionId, { simulatedLatencyMs: 650 });
    expect(slow.withinSla).toBe(false);
    expect(slow.session.slaPassed).toBe(false);

    const closed = sandbox.closeSession(session.sessionId);
    expect(closed?.state).toBe('closed');
    expect(sandbox.getSession(session.sessionId)).toBeNull();
  });
});
