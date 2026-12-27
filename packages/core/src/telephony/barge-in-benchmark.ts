import {
  MediaStreamGateway,
  MediaStreamSession,
  WebSocketLike,
  encodeMulawSample,
} from './streams.js';
import { MockSpeechProvider, SpeechPipeline } from './speech.js';

export type BenchmarkProtocol = 'twilio' | 'freeswitch';

export interface LatencyDistribution {
  samples: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface BargeInSampleResult {
  iteration: number;
  protocol: BenchmarkProtocol;
  vadDetectionMs: number;
  ttsCancelMs: number;
  clearDispatchMs: number;
  totalMs: number;
  silenceRejected: boolean;
  ttsCancelled: boolean;
  clearCommandVerified: boolean;
  outboundFramesBeforeCancel: number;
  totalTtsFramesQueued: number;
}

export interface ProtocolBenchmarkSummary {
  protocol: BenchmarkProtocol;
  expectedClearCommand: 'clear' | 'uuid_break';
  iterations: number;
  warmupIterations: number;
  slaThresholdMs: number;
  slaPassed: boolean;
  failures: number;
  silenceFalsePositives: number;
  ttsCancelSuccessCount: number;
  clearCommandVerifiedCount: number;
  total: LatencyDistribution;
  stages: {
    vadDetection: LatencyDistribution;
    clearDispatch: LatencyDistribution;
    ttsCancel: LatencyDistribution;
  };
  sampleWireCommand: Record<string, unknown> | null;
}

export interface BargeInBenchmarkConfig {
  /** Number of measured barge-in iterations per protocol (default: 200). */
  iterations?: number;
  /** Warmup iterations excluded from metrics to stabilize V8 JIT (default: 20). */
  warmupIterations?: number;
  /** Maximum permitted p95 total barge-in latency in ms (default: 500). */
  slaThresholdMs?: number;
  /** Protocols to benchmark (default: ['twilio', 'freeswitch']). */
  protocols?: BenchmarkProtocol[];
  /** Number of outbound 20ms TTS audio frames queued per turn (default: 10). */
  ttsFramesPerTurn?: number;
  /** Index of outbound TTS frame on which caller speech arrives (default: 2). */
  interruptOnFrameIndex?: number;
  /** Tenant ID stamped on synthetic sessions (default: 'tenant_acme_hvac_001'). */
  tenantId?: string;
}

export interface BargeInBenchmarkReport {
  generatedAt: string;
  nodeVersion: string;
  platform: string;
  slaThresholdMs: number;
  overallSlaPassed: boolean;
  protocols: ProtocolBenchmarkSummary[];
}

/**
 * Generates a deterministic 20ms (160-sample @ 8kHz) G.711 μ-law digital silence frame (0xFF).
 */
export function generateMulawSilenceFrame(sampleCount: number = 160): string {
  return Buffer.alloc(sampleCount, 0xff).toString('base64');
}

/**
 * Generates a deterministic 20ms (160-sample @ 8kHz) G.711 μ-law voiced speech tone frame.
 */
export function generateMulawSpeechFrame(
  sampleCount: number = 160,
  frequencyHz: number = 440,
  amplitude: number = 0.65,
  sampleRate: number = 8000
): string {
  const buf = Buffer.alloc(sampleCount);
  const peak = Math.round(32000 * Math.max(0.05, Math.min(1, amplitude)));
  for (let i = 0; i < sampleCount; i++) {
    const pcm = Math.round(peak * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate));
    buf[i] = encodeMulawSample(pcm);
  }
  return buf.toString('base64');
}

function roundMs(value: number): number {
  return Number(Math.max(0, value).toFixed(4));
}

function nsToMs(deltaNs: bigint): number {
  return Number(deltaNs) / 1_000_000;
}

/**
 * Computes deterministic nearest-rank percentile distribution over millisecond samples.
 */
export function computeLatencyDistribution(values: number[]): LatencyDistribution {
  if (values.length === 0) {
    return {
      samples: 0,
      minMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const percentile = (p: number): number => {
    const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
    return sorted[idx];
  };

  const sum = sorted.reduce((acc, v) => acc + v, 0);

  return {
    samples: n,
    minMs: roundMs(sorted[0]),
    meanMs: roundMs(sum / n),
    p50Ms: roundMs(percentile(50)),
    p95Ms: roundMs(percentile(95)),
    p99Ms: roundMs(percentile(99)),
    maxMs: roundMs(sorted[n - 1]),
  };
}

/**
 * Deterministic sub-500ms Twilio Media Streams & FreeSWITCH ESL/WebSocket barge-in
 * latency benchmark harness exercising the real MediaStreamGateway, MediaStreamSession
 * (μ-law VAD + protocol clear/uuid_break dispatch), and SpeechPipeline (AbortController TTS cancel).
 */
export class BargeInBenchmarkHarness {
  private readonly config: Required<BargeInBenchmarkConfig>;
  private readonly silenceFrame: string;
  private readonly speechFrame: string;
  private readonly ttsFrame: string;

  constructor(config?: BargeInBenchmarkConfig) {
    const ttsFramesPerTurn = Math.max(3, config?.ttsFramesPerTurn ?? 10);
    const interruptOnFrameIndex = Math.max(
      0,
      Math.min(ttsFramesPerTurn - 2, config?.interruptOnFrameIndex ?? 2)
    );

    this.config = {
      iterations: Math.max(1, config?.iterations ?? 200),
      warmupIterations: Math.max(0, config?.warmupIterations ?? 20),
      slaThresholdMs: config?.slaThresholdMs ?? 500,
      protocols: config?.protocols ?? ['twilio', 'freeswitch'],
      ttsFramesPerTurn,
      interruptOnFrameIndex,
      tenantId: config?.tenantId ?? 'tenant_acme_hvac_001',
    };

    this.silenceFrame = generateMulawSilenceFrame(160);
    this.speechFrame = generateMulawSpeechFrame(160, 440, 0.65);
    this.ttsFrame = generateMulawSpeechFrame(160, 300, 0.45);
  }

  private buildStartFrame(protocol: BenchmarkProtocol, streamSid: string, callSid: string): string {
    if (protocol === 'twilio') {
      return JSON.stringify({
        event: 'start',
        sequenceNumber: '1',
        start: {
          streamSid,
          accountSid: 'AC_BENCHMARK_00000000000000000000',
          callSid,
          tracks: ['inbound', 'outbound'],
          mediaFormat: {
            encoding: 'audio/x-mulaw',
            sampleRate: 8000,
            channels: 1,
          },
          customParameters: {
            tenantId: this.config.tenantId,
          },
        },
      });
    }

    return JSON.stringify({
      event: 'freeswitch.start',
      streamSid,
      uuid: callSid,
      tenantId: this.config.tenantId,
      mediaFormat: {
        encoding: 'audio/x-mulaw',
        sampleRate: 8000,
        channels: 1,
      },
    });
  }

  private buildInboundMediaFrame(
    protocol: BenchmarkProtocol,
    streamSid: string,
    callSid: string,
    payload: string,
    chunkSeq: number
  ): string {
    if (protocol === 'twilio') {
      return JSON.stringify({
        event: 'media',
        streamSid,
        sequenceNumber: String(chunkSeq + 1),
        media: {
          track: 'inbound',
          chunk: String(chunkSeq),
          timestamp: String(chunkSeq * 20),
          payload,
        },
      });
    }

    return JSON.stringify({
      event: 'freeswitch.media',
      streamSid,
      uuid: callSid,
      payload,
    });
  }

  private buildStopFrame(protocol: BenchmarkProtocol, streamSid: string, callSid: string): string {
    if (protocol === 'twilio') {
      return JSON.stringify({
        event: 'stop',
        streamSid,
        stop: {
          accountSid: 'AC_BENCHMARK_00000000000000000000',
          callSid,
        },
      });
    }

    return JSON.stringify({
      event: 'freeswitch.stop',
      streamSid,
      uuid: callSid,
    });
  }

  private verifyClearFrame(
    protocol: BenchmarkProtocol,
    frame: Record<string, unknown> | null,
    streamSid: string,
    callSid: string
  ): boolean {
    if (!frame || frame.event !== 'clear') return false;
    if (protocol === 'twilio') {
      return frame.streamSid === streamSid;
    }
    return (
      frame.command === 'uuid_break' &&
      frame.uuid === callSid &&
      frame.streamSid === streamSid &&
      frame.callSid === callSid &&
      frame.all === true
    );
  }

  /**
   * Executes a single end-to-end barge-in iteration through the real
   * MediaStreamGateway -> MediaStreamSession -> SpeechPipeline flow.
   */
  public async runSingleIteration(
    protocol: BenchmarkProtocol,
    iteration: number
  ): Promise<{ sample: BargeInSampleResult; wireCommand: Record<string, unknown> | null }> {
    const gateway = new MediaStreamGateway();
    const streamSid = `${protocol === 'twilio' ? 'MZ' : 'FS'}_bench_${iteration}`;
    const callSid = protocol === 'twilio' ? `CA_bench_${iteration}` : `fs-uuid-bench-${iteration}`;

    let clearSentAtNs: bigint | null = null;
    let capturedClearFrame: Record<string, unknown> | null = null;

    const mockSocket: WebSocketLike = {
      send: (raw: string) => {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.event === 'clear' && clearSentAtNs === null) {
          clearSentAtNs = process.hrtime.bigint();
          capturedClearFrame = parsed;
        }
      },
      close: () => {
        // no-op in benchmark harness
      },
    };

    const session: MediaStreamSession | null = gateway.handleMessage(
      mockSocket,
      this.buildStartFrame(protocol, streamSid, callSid)
    );
    if (!session) {
      throw new Error(`Failed to initialize ${protocol} media stream session.`);
    }

    const mockSpeech = new MockSpeechProvider({ cannedAudioBase64: this.ttsFrame });
    const pipeline = new SpeechPipeline({
      session,
      stt: mockSpeech,
      tts: mockSpeech,
    });

    let ttsCancelledAtNs: bigint | null = null;
    pipeline.once('ttsCancelled', (evt: { timestampNs: bigint }) => {
      ttsCancelledAtNs = evt.timestampNs;
    });

    const ttsChunks = Array.from({ length: this.config.ttsFramesPerTurn }, () => this.ttsFrame);
    const silenceMsg = this.buildInboundMediaFrame(protocol, streamSid, callSid, this.silenceFrame, 1);
    const speechMsg = this.buildInboundMediaFrame(protocol, streamSid, callSid, this.speechFrame, 2);

    let silenceRejected = true;
    let bargeInStartNs: bigint | null = null;

    const streamOutcome = await pipeline.streamSpeechChunks(ttsChunks, {
      onChunkSent: (idx) => {
        if (idx === 0) {
          // Verify digital silence frame does NOT trigger a false barge-in
          gateway.handleMessage(mockSocket, silenceMsg);
          if (session.getStats().bargeInCount !== 0 || !session.getStats().isStreamingToCaller) {
            silenceRejected = false;
          }
        }
        if (idx === this.config.interruptOnFrameIndex) {
          // Caller begins speaking mid-TTS: measure full barge-in latency from frame arrival
          bargeInStartNs = process.hrtime.bigint();
          gateway.handleMessage(mockSocket, speechMsg);
        }
      },
    });

    const stats = session.getStats();
    const vadDetectedAtNs = stats.lastVadDetectedAtNs;

    // Cleanly close session
    gateway.handleMessage(mockSocket, this.buildStopFrame(protocol, streamSid, callSid));

    const clearCommandVerified = this.verifyClearFrame(
      protocol,
      capturedClearFrame,
      streamSid,
      callSid
    );
    const ttsCancelled =
      streamOutcome.cancelled &&
      pipeline.getBargeInMetrics().cancelledSpeechCount === 1 &&
      streamOutcome.chunksSent < this.config.ttsFramesPerTurn;

    const startNs = bargeInStartNs ?? process.hrtime.bigint();
    const vadEndNs = vadDetectedAtNs && vadDetectedAtNs >= startNs ? vadDetectedAtNs : startNs;
    const clearEndNs = clearSentAtNs && clearSentAtNs >= vadEndNs ? clearSentAtNs : vadEndNs;
    const cancelEndNs =
      ttsCancelledAtNs && ttsCancelledAtNs >= clearEndNs ? ttsCancelledAtNs : clearEndNs;

    const sample: BargeInSampleResult = {
      iteration,
      protocol,
      vadDetectionMs: roundMs(nsToMs(vadEndNs - startNs)),
      clearDispatchMs: roundMs(nsToMs(clearEndNs - vadEndNs)),
      ttsCancelMs: roundMs(nsToMs(cancelEndNs - clearEndNs)),
      totalMs: roundMs(nsToMs(cancelEndNs - startNs)),
      silenceRejected,
      ttsCancelled,
      clearCommandVerified,
      outboundFramesBeforeCancel: streamOutcome.chunksSent,
      totalTtsFramesQueued: this.config.ttsFramesPerTurn,
    };

    return { sample, wireCommand: capturedClearFrame };
  }

  /**
   * Benchmarks a single telephony protocol across warmup + measured iterations.
   */
  public async benchmarkProtocol(protocol: BenchmarkProtocol): Promise<ProtocolBenchmarkSummary> {
    for (let w = 0; w < this.config.warmupIterations; w++) {
      await this.runSingleIteration(protocol, -1 - w);
    }

    const totalLatencies: number[] = [];
    const vadLatencies: number[] = [];
    const clearLatencies: number[] = [];
    const cancelLatencies: number[] = [];

    let failures = 0;
    let silenceFalsePositives = 0;
    let ttsCancelSuccessCount = 0;
    let clearCommandVerifiedCount = 0;
    let sampleWireCommand: Record<string, unknown> | null = null;

    for (let i = 0; i < this.config.iterations; i++) {
      const { sample, wireCommand } = await this.runSingleIteration(protocol, i);
      if (!sampleWireCommand && wireCommand) {
        sampleWireCommand = wireCommand;
      }

      totalLatencies.push(sample.totalMs);
      vadLatencies.push(sample.vadDetectionMs);
      clearLatencies.push(sample.clearDispatchMs);
      cancelLatencies.push(sample.ttsCancelMs);

      if (!sample.silenceRejected) silenceFalsePositives++;
      if (sample.ttsCancelled) ttsCancelSuccessCount++;
      if (sample.clearCommandVerified) clearCommandVerifiedCount++;
      if (!sample.silenceRejected || !sample.ttsCancelled || !sample.clearCommandVerified) {
        failures++;
      }
    }

    const total = computeLatencyDistribution(totalLatencies);
    const slaPassed =
      total.p95Ms < this.config.slaThresholdMs &&
      failures === 0 &&
      silenceFalsePositives === 0;

    return {
      protocol,
      expectedClearCommand: protocol === 'freeswitch' ? 'uuid_break' : 'clear',
      iterations: this.config.iterations,
      warmupIterations: this.config.warmupIterations,
      slaThresholdMs: this.config.slaThresholdMs,
      slaPassed,
      failures,
      silenceFalsePositives,
      ttsCancelSuccessCount,
      clearCommandVerifiedCount,
      total,
      stages: {
        vadDetection: computeLatencyDistribution(vadLatencies),
        clearDispatch: computeLatencyDistribution(clearLatencies),
        ttsCancel: computeLatencyDistribution(cancelLatencies),
      },
      sampleWireCommand,
    };
  }

  /**
   * Executes the full Twilio + FreeSWITCH barge-in benchmark suite and asserts SLA compliance.
   */
  public async run(): Promise<BargeInBenchmarkReport> {
    const results: ProtocolBenchmarkSummary[] = [];
    for (const protocol of this.config.protocols) {
      results.push(await this.benchmarkProtocol(protocol));
    }

    const overallSlaPassed = results.every((r) => r.slaPassed);

    return {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      slaThresholdMs: this.config.slaThresholdMs,
      overallSlaPassed,
      protocols: results,
    };
  }
}

/**
 * Renders a BargeInBenchmarkReport as a clean Markdown benchmark document.
 */
export function formatBargeInReportMarkdown(report: BargeInBenchmarkReport): string {
  const lines: string[] = [
    '# Sub-500ms Twilio & FreeSWITCH Barge-In Latency Benchmark',
    '',
    `> **SLA Target:** \`p95 < ${report.slaThresholdMs}ms\` | **Status:** ${report.overallSlaPassed ? 'PASS' : 'FAIL'} | **Runtime:** Node ${report.nodeVersion} (${report.platform}) | **Generated:** ${report.generatedAt}`,
    '',
    'This report is generated deterministically by `npm run bench:barge-in` (`scripts/cli/run-barge-in-benchmark.ts`), exercising the real `MediaStreamGateway`, `MediaStreamSession` (ITU-T G.711 μ-law RMS VAD + outbound protocol interrupt frame), and `SpeechPipeline` (`AbortController` TTS stream cancellation) across both **Twilio Media Streams** (`clear`) and **FreeSWITCH ESL/WebSocket** (`uuid_break`).',
    '',
    '## End-to-End Barge-In Latency Summary (ms)',
    '',
    '| Protocol | Clear Command | Iterations | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Silence False Positives | TTS Cancel Rate | SLA (`p95 < 500ms`) |',
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |',
  ];

  for (const p of report.protocols) {
    const cancelRate = `${p.ttsCancelSuccessCount}/${p.iterations}`;
    lines.push(
      `| **${p.protocol}** | \`${p.expectedClearCommand}\` | ${p.iterations} | ${p.total.p50Ms.toFixed(4)} | ${p.total.p95Ms.toFixed(4)} | ${p.total.p99Ms.toFixed(4)} | ${p.total.maxMs.toFixed(4)} | ${p.silenceFalsePositives} | ${cancelRate} | ${p.slaPassed ? 'PASS' : 'FAIL'} |`
    );
  }

  lines.push('', '## Pipeline Stage Breakdown (ms)', '');

  for (const p of report.protocols) {
    lines.push(
      `### ${p.protocol === 'twilio' ? 'Twilio Media Streams (`clear`)' : 'FreeSWITCH ESL / WebSocket (`uuid_break`)'}`,
      '',
      '| Pipeline Stage | Min (ms) | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |',
      '| :--- | ---: | ---: | ---: | ---: | ---: | ---: |',
      `| 1. Frame Parse + μ-law VAD Detection | ${p.stages.vadDetection.minMs.toFixed(4)} | ${p.stages.vadDetection.meanMs.toFixed(4)} | ${p.stages.vadDetection.p50Ms.toFixed(4)} | ${p.stages.vadDetection.p95Ms.toFixed(4)} | ${p.stages.vadDetection.p99Ms.toFixed(4)} | ${p.stages.vadDetection.maxMs.toFixed(4)} |`,
      `| 2. Outbound \`${p.expectedClearCommand}\` Dispatch | ${p.stages.clearDispatch.minMs.toFixed(4)} | ${p.stages.clearDispatch.meanMs.toFixed(4)} | ${p.stages.clearDispatch.p50Ms.toFixed(4)} | ${p.stages.clearDispatch.p95Ms.toFixed(4)} | ${p.stages.clearDispatch.p99Ms.toFixed(4)} | ${p.stages.clearDispatch.maxMs.toFixed(4)} |`,
      `| 3. TTS \`AbortController\` Stream Cancel | ${p.stages.ttsCancel.minMs.toFixed(4)} | ${p.stages.ttsCancel.meanMs.toFixed(4)} | ${p.stages.ttsCancel.p50Ms.toFixed(4)} | ${p.stages.ttsCancel.p95Ms.toFixed(4)} | ${p.stages.ttsCancel.p99Ms.toFixed(4)} | ${p.stages.ttsCancel.maxMs.toFixed(4)} |`,
      `| **Total End-to-End Barge-In** | **${p.total.minMs.toFixed(4)}** | **${p.total.meanMs.toFixed(4)}** | **${p.total.p50Ms.toFixed(4)}** | **${p.total.p95Ms.toFixed(4)}** | **${p.total.p99Ms.toFixed(4)}** | **${p.total.maxMs.toFixed(4)}** |`,
      ''
    );

    if (p.sampleWireCommand) {
      lines.push(
        'Verified outbound wire interrupt command:',
        '',
        '```json',
        JSON.stringify(p.sampleWireCommand, null, 2),
        '```',
        ''
      );
    }
  }

  lines.push(
    '## Reproducing Locally & in CI',
    '',
    '```bash',
    '# Run deterministic 200-iteration benchmark and assert p95 < 500ms',
    'npm run bench:barge-in',
    '',
    '# Emit JSON metrics or regenerate docs/BARGE_IN_BENCHMARK.md',
    'npm run bench:barge-in -- --iterations 200 --json',
    'npm run bench:barge-in -- --iterations 200 --write-doc docs/BARGE_IN_BENCHMARK.md',
    '```',
    ''
  );

  return lines.join('\n');
}
