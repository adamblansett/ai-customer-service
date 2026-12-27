import { describe, it, expect, vi } from 'vitest';
import {
  MediaStreamGateway,
  MediaStreamSession,
  SpeechPipeline,
  MockSpeechProvider,
  BargeInBenchmarkHarness,
  generateMulawSilenceFrame,
  generateMulawSpeechFrame,
  computeMulawRms,
  computeLatencyDistribution,
  formatBargeInReportMarkdown,
  type WebSocketLike,
} from '../telephony/index.js';

describe('Sub-500ms Twilio & FreeSWITCH Barge-In Benchmark & Interrupt Pipeline', () => {
  it('distinguishes G.711 μ-law silence from voiced speech via RMS VAD', () => {
    const silenceFrame = generateMulawSilenceFrame(160);
    const speechFrame = generateMulawSpeechFrame(160, 440, 0.65);

    const silenceEnergy = computeMulawRms(silenceFrame);
    const speechEnergy = computeMulawRms(speechFrame);

    expect(silenceEnergy.payloadBytes).toBe(160);
    expect(silenceEnergy.rms).toBe(0);
    expect(speechEnergy.payloadBytes).toBe(160);
    expect(speechEnergy.rms).toBeGreaterThan(0.2);
  });

  it('ignores digital silence frames and dispatches FreeSWITCH uuid_break on voiced barge-in', () => {
    const gateway = new MediaStreamGateway();
    const sentFrames: Record<string, unknown>[] = [];
    const mockSocket: WebSocketLike = {
      send: (raw: string) => sentFrames.push(JSON.parse(raw)),
      close: vi.fn(),
    };

    const session = gateway.handleMessage(
      mockSocket,
      JSON.stringify({
        event: 'freeswitch.start',
        streamSid: 'FS_stream_001',
        uuid: 'fs-call-uuid-999',
        tenantId: 'tenant_acme_hvac_001',
      })
    );

    expect(session).not.toBeNull();
    expect(session!.protocol).toBe('freeswitch');

    const ttsFrame = generateMulawSpeechFrame(160, 300, 0.4);
    session!.sendAudio(ttsFrame);
    expect(session!.getStats().isStreamingToCaller).toBe(true);

    // Silence must NOT trigger barge-in
    gateway.handleMessage(
      mockSocket,
      JSON.stringify({
        event: 'freeswitch.media',
        streamSid: 'FS_stream_001',
        uuid: 'fs-call-uuid-999',
        payload: generateMulawSilenceFrame(160),
      })
    );
    expect(session!.getStats().isStreamingToCaller).toBe(true);
    expect(session!.getStats().bargeInCount).toBe(0);

    // Voiced caller speech MUST trigger immediate uuid_break
    let bargeInEvent: Record<string, unknown> | null = null;
    session!.on('bargeIn', (evt) => {
      bargeInEvent = evt;
    });

    gateway.handleMessage(
      mockSocket,
      JSON.stringify({
        event: 'freeswitch.media',
        streamSid: 'FS_stream_001',
        uuid: 'fs-call-uuid-999',
        payload: generateMulawSpeechFrame(160, 440, 0.7),
      })
    );

    expect(session!.getStats().isStreamingToCaller).toBe(false);
    expect(session!.getStats().bargeInCount).toBe(1);
    expect(bargeInEvent).not.toBeNull();
    expect(bargeInEvent!.command).toBe('uuid_break');

    const breakFrame = sentFrames.find((f) => f.event === 'clear');
    expect(breakFrame).toEqual({
      event: 'clear',
      command: 'uuid_break',
      uuid: 'fs-call-uuid-999',
      streamSid: 'FS_stream_001',
      callSid: 'fs-call-uuid-999',
      all: true,
    });

    gateway.handleMessage(
      mockSocket,
      JSON.stringify({ event: 'freeswitch.stop', streamSid: 'FS_stream_001', uuid: 'fs-call-uuid-999' })
    );
    expect(gateway.getActiveCount()).toBe(0);
  });

  it('cancels active SpeechPipeline TTS stream immediately upon Twilio barge-in', async () => {
    const sentFrames: Record<string, unknown>[] = [];
    const mockSocket: WebSocketLike = {
      send: (raw: string) => sentFrames.push(JSON.parse(raw)),
      close: vi.fn(),
    };

    const session = new MediaStreamSession({
      streamSid: 'MZ_cancel_test',
      callSid: 'CA_cancel_test',
      tenantId: 'tenant_acme_hvac_001',
      protocol: 'twilio',
      socket: mockSocket,
    });

    const mockSpeech = new MockSpeechProvider();
    const pipeline = new SpeechPipeline({ session, stt: mockSpeech, tts: mockSpeech });

    const ttsCancelledEvents: unknown[] = [];
    pipeline.on('ttsCancelled', (evt) => ttsCancelledEvents.push(evt));

    const ttsChunks = Array.from({ length: 12 }, () => generateMulawSpeechFrame(160, 320, 0.4));
    const result = await pipeline.streamSpeechChunks(ttsChunks, {
      onChunkSent: (idx) => {
        if (idx === 2) {
          session.handleInboundMedia(generateMulawSpeechFrame(160, 440, 0.7));
        }
      },
    });

    expect(result.cancelled).toBe(true);
    expect(result.chunksSent).toBe(3);
    expect(result.totalChunks).toBe(12);
    expect(ttsCancelledEvents).toHaveLength(1);
    expect(pipeline.getBargeInMetrics().cancelledSpeechCount).toBe(1);
    expect(pipeline.getBargeInMetrics().isSpeaking).toBe(false);

    const clearFrame = sentFrames.find((f) => f.event === 'clear');
    expect(clearFrame).toEqual({
      event: 'clear',
      streamSid: 'MZ_cancel_test',
    });
  });

  it('computes accurate nearest-rank latency percentiles', () => {
    const dist = computeLatencyDistribution([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    expect(dist.samples).toBe(10);
    expect(dist.minMs).toBe(10);
    expect(dist.meanMs).toBe(55);
    expect(dist.p50Ms).toBe(50);
    expect(dist.p95Ms).toBe(100);
    expect(dist.p99Ms).toBe(100);
    expect(dist.maxMs).toBe(100);
  });

  it('satisfies sub-500ms p95 barge-in SLA for both Twilio Media Streams and FreeSWITCH ESL/WebSocket', async () => {
    const harness = new BargeInBenchmarkHarness({
      iterations: 60,
      warmupIterations: 10,
      slaThresholdMs: 500,
      protocols: ['twilio', 'freeswitch'],
    });

    const report = await harness.run();

    expect(report.overallSlaPassed).toBe(true);
    expect(report.slaThresholdMs).toBe(500);
    expect(report.protocols).toHaveLength(2);

    for (const summary of report.protocols) {
      expect(summary.slaPassed).toBe(true);
      expect(summary.failures).toBe(0);
      expect(summary.silenceFalsePositives).toBe(0);
      expect(summary.ttsCancelSuccessCount).toBe(60);
      expect(summary.clearCommandVerifiedCount).toBe(60);

      // Percentile ordering & sub-500ms SLA invariant
      expect(summary.total.p95Ms).toBeLessThan(500);
      expect(summary.total.minMs).toBeLessThanOrEqual(summary.total.p50Ms);
      expect(summary.total.p50Ms).toBeLessThanOrEqual(summary.total.p95Ms);
      expect(summary.total.p95Ms).toBeLessThanOrEqual(summary.total.p99Ms);
      expect(summary.total.p99Ms).toBeLessThanOrEqual(summary.total.maxMs);

      // Per-stage measurements populated
      expect(summary.stages.vadDetection.samples).toBe(60);
      expect(summary.stages.clearDispatch.samples).toBe(60);
      expect(summary.stages.ttsCancel.samples).toBe(60);
    }

    const twilio = report.protocols.find((p) => p.protocol === 'twilio')!;
    const freeswitch = report.protocols.find((p) => p.protocol === 'freeswitch')!;
    expect(twilio.expectedClearCommand).toBe('clear');
    expect(twilio.sampleWireCommand?.event).toBe('clear');
    expect(freeswitch.expectedClearCommand).toBe('uuid_break');
    expect(freeswitch.sampleWireCommand?.command).toBe('uuid_break');
    expect(freeswitch.sampleWireCommand?.all).toBe(true);

    // Markdown report contains summary & stage breakdowns
    const markdown = formatBargeInReportMarkdown(report);
    expect(markdown).toContain('# Sub-500ms Twilio & FreeSWITCH Barge-In Latency Benchmark');
    expect(markdown).toContain('**twilio**');
    expect(markdown).toContain('**freeswitch**');
    expect(markdown).toContain('uuid_break');
    expect(markdown).toContain('PASS');
  });
});
