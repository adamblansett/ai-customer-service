# Live WebRTC Voice Demo Sandbox (`v1.1.0`)

Test full-duplex voice UX, SDP offer/answer negotiation, and sub-500ms barge-in SLA telemetry locally without provisioning a Twilio/Telnyx trunk.

## Endpoints

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/v1/voice/webrtc/sessions` | Create a new WebRTC sandbox session with STUN/ICE configuration |
| `GET` | `/api/v1/voice/webrtc/sessions/:sessionId` | Inspect session state, SDP, latencies, and transcript |
| `POST` | `/api/v1/voice/webrtc/sessions/:sessionId/offer` | Submit an SDP offer (`v=0`, `m=audio`) and receive a synthetic Opus/PCMU SDP answer |
| `POST` | `/api/v1/voice/webrtc/sessions/:sessionId/barge-in` | Trigger a simulated caller interruption and verify `<= 500ms` SLA |
| `DELETE` | `/api/v1/voice/webrtc/sessions/:sessionId` | Tear down the sandbox session |

## Quick Walkthrough

```bash
# 1. Start session
curl -s -X POST http://localhost:3001/api/v1/voice/webrtc/sessions \
  -H 'Content-Type: application/json' -d '{"tenantId":"tenant_demo"}'

# 2. Negotiate SDP
curl -s -X POST http://localhost:3001/api/v1/voice/webrtc/sessions/<id>/offer \
  -H 'Content-Type: application/json' -d '{"sdp":"v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"}'

# 3. Record barge-in
curl -s -X POST http://localhost:3001/api/v1/voice/webrtc/sessions/<id>/barge-in \
  -H 'Content-Type: application/json' -d '{"callerText":"Hold on, can I reschedule?"}'
```
