# Sub-500ms Twilio & FreeSWITCH Barge-In Latency Benchmark

> **SLA Target:** `p95 < 500ms` | **Status:** PASS | **Runtime:** Node v22.23.5 (linux-x64) | **Generated:** 2026-12-27T01:43:03.504Z

This report is generated deterministically by `npm run bench:barge-in` (`scripts/cli/run-barge-in-benchmark.ts`), exercising the real `MediaStreamGateway`, `MediaStreamSession` (ITU-T G.711 μ-law RMS VAD + outbound protocol interrupt frame), and `SpeechPipeline` (`AbortController` TTS stream cancellation) across both **Twilio Media Streams** (`clear`) and **FreeSWITCH ESL/WebSocket** (`uuid_break`).

## End-to-End Barge-In Latency Summary (ms)

| Protocol | Clear Command | Iterations | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Silence False Positives | TTS Cancel Rate | SLA (`p95 < 500ms`) |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **twilio** | `clear` | 200 | 0.0067 | 0.0353 | 0.0746 | 0.6694 | 0 | 200/200 | PASS |
| **freeswitch** | `uuid_break` | 200 | 0.0067 | 0.0121 | 0.0432 | 0.0963 | 0 | 200/200 | PASS |

## Pipeline Stage Breakdown (ms)

### Twilio Media Streams (`clear`)

| Pipeline Stage | Min (ms) | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1. Frame Parse + μ-law VAD Detection | 0.0019 | 0.0058 | 0.0022 | 0.0157 | 0.0486 | 0.0621 |
| 2. Outbound `clear` Dispatch | 0.0008 | 0.0014 | 0.0009 | 0.0028 | 0.0040 | 0.0341 |
| 3. TTS `AbortController` Stream Cancel | 0.0018 | 0.0073 | 0.0021 | 0.0120 | 0.0358 | 0.6378 |
| **Total End-to-End Barge-In** | **0.0047** | **0.0145** | **0.0067** | **0.0353** | **0.0746** | **0.6694** |

Verified outbound wire interrupt command:

```json
{
  "event": "clear",
  "streamSid": "MZ_bench_0"
}
```

### FreeSWITCH ESL / WebSocket (`uuid_break`)

| Pipeline Stage | Min (ms) | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1. Frame Parse + μ-law VAD Detection | 0.0016 | 0.0026 | 0.0018 | 0.0054 | 0.0097 | 0.0291 |
| 2. Outbound `uuid_break` Dispatch | 0.0013 | 0.0017 | 0.0014 | 0.0032 | 0.0042 | 0.0118 |
| 3. TTS `AbortController` Stream Cancel | 0.0017 | 0.0033 | 0.0020 | 0.0050 | 0.0308 | 0.0917 |
| **Total End-to-End Barge-In** | **0.0047** | **0.0076** | **0.0067** | **0.0121** | **0.0432** | **0.0963** |

Verified outbound wire interrupt command:

```json
{
  "event": "clear",
  "command": "uuid_break",
  "uuid": "fs-uuid-bench-0",
  "streamSid": "FS_bench_0",
  "callSid": "fs-uuid-bench-0",
  "all": true
}
```

## Reproducing Locally & in CI

```bash
# Run deterministic 200-iteration benchmark and assert p95 < 500ms
npm run bench:barge-in

# Emit JSON metrics or regenerate docs/BARGE_IN_BENCHMARK.md
npm run bench:barge-in -- --iterations 200 --json
npm run bench:barge-in -- --iterations 200 --write-doc docs/BARGE_IN_BENCHMARK.md
```
