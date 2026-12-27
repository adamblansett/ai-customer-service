import { EventEmitter } from 'node:events';

export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type StreamProtocol = 'twilio' | 'freeswitch' | 'generic';

export interface StreamMediaFormat {
  encoding: 'audio/x-mulaw' | 'audio/x-alaw' | 'audio/l16' | 'opus';
  sampleRate: number;
  channels: number;
}

export interface TwilioStartPayload {
  streamSid: string;
  accountSid: string;
  callSid: string;
  tracks: string[];
  customParameters?: Record<string, string>;
  mediaFormat?: StreamMediaFormat;
}

export interface TwilioMediaPayload {
  track: string;
  chunk: string;
  timestamp: string;
  payload: string; // base64 encoded audio
}

export interface TwilioInboundMessage {
  event: 'connected' | 'start' | 'media' | 'stop' | 'mark';
  sequenceNumber?: string;
  protocol?: string;
  version?: string;
  streamSid?: string;
  start?: TwilioStartPayload;
  media?: TwilioMediaPayload;
  stop?: { accountSid: string; callSid: string };
  mark?: { name: string };
}

export interface TwilioOutboundMediaMessage {
  event: 'media';
  streamSid: string;
  media: {
    payload: string; // base64 encoded mulaw
  };
}

export interface TwilioOutboundClearMessage {
  event: 'clear';
  streamSid: string;
}

export interface TwilioOutboundMarkMessage {
  event: 'mark';
  streamSid: string;
  mark: {
    name: string;
  };
}

export type TwilioOutboundMessage =
  | TwilioOutboundMediaMessage
  | TwilioOutboundClearMessage
  | TwilioOutboundMarkMessage;

export interface FreeSwitchStartPayload {
  streamSid: string;
  uuid: string;
  tenantId?: string;
  mediaFormat?: StreamMediaFormat;
  customParameters?: Record<string, string>;
}

export interface FreeSwitchOutboundBreakMessage {
  event: 'clear';
  command: 'uuid_break';
  uuid: string;
  streamSid: string;
  callSid: string;
  all: boolean;
}

export interface VadConfig {
  enabled?: boolean;
  /** Minimum normalized RMS amplitude (0.0 - 1.0) required to classify a frame as speech. */
  rmsThreshold?: number;
  /** Minimum base64 payload length before classifying as speech (filters tiny keepalives). */
  minPayloadLength?: number;
}

export interface VadDecision {
  isSpeech: boolean;
  rms: number;
  payloadBytes: number;
}

/**
 * Decodes a single ITU-T G.711 μ-law byte into a signed 16-bit linear PCM sample (-32124..32124).
 * Digital silence (0xFF or 0x7F) decodes to 0.
 */
export function decodeMulawByte(mulawByte: number): number {
  const inverted = ~mulawByte & 0xff;
  const sign = inverted & 0x80;
  const exponent = (inverted >> 4) & 0x07;
  const mantissa = inverted & 0x0f;
  const sample = ((mantissa << 3) + 0x84) << exponent;
  const linear = sample - 0x84;
  return sign !== 0 ? -linear : linear;
}

/**
 * Encodes a signed 16-bit linear PCM sample into an ITU-T G.711 μ-law byte.
 */
export function encodeMulawSample(sample: number): number {
  const MULAW_BIAS = 0x84;
  const MULAW_CLIP = 32635;
  let pcm = Math.max(-MULAW_CLIP, Math.min(MULAW_CLIP, Math.round(sample)));
  const sign = pcm < 0 ? 0x80 : 0x00;
  if (pcm < 0) pcm = -pcm;
  pcm += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // find highest set bit
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/**
 * Computes normalized RMS speech energy (0.0 to 1.0) over a base64-encoded G.711 μ-law payload.
 */
export function computeMulawRms(base64Payload: string): { rms: number; payloadBytes: number } {
  if (!base64Payload) return { rms: 0, payloadBytes: 0 };
  const buf = Buffer.from(base64Payload, 'base64');
  if (buf.length === 0) return { rms: 0, payloadBytes: 0 };

  let sumSquares = 0;
  for (let i = 0; i < buf.length; i++) {
    const normalized = decodeMulawByte(buf[i]) / 32768;
    sumSquares += normalized * normalized;
  }
  return {
    rms: Math.sqrt(sumSquares / buf.length),
    payloadBytes: buf.length,
  };
}

export interface StreamSessionConfig {
  streamSid: string;
  callSid: string;
  tenantId: string;
  protocol: StreamProtocol;
  socket: WebSocketLike;
  mediaFormat?: StreamMediaFormat;
  customParameters?: Record<string, string>;
  vadConfig?: VadConfig;
}

export class MediaStreamSession extends EventEmitter {
  public readonly streamSid: string;
  public readonly callSid: string;
  public readonly tenantId: string;
  public readonly protocol: StreamProtocol;
  public readonly mediaFormat: StreamMediaFormat;
  public readonly customParameters: Record<string, string>;
  private readonly vadConfig: Required<VadConfig>;
  private socket: WebSocketLike;
  private isClosed: boolean = false;
  private isStreamingToCaller: boolean = false;
  private inboundChunkCount: number = 0;
  private outboundChunkCount: number = 0;
  private bargeInCount: number = 0;
  private lastVadDetectedAtNs: bigint | null = null;
  private lastBargeInAtNs: bigint | null = null;

  constructor(config: StreamSessionConfig) {
    super();
    this.streamSid = config.streamSid;
    this.callSid = config.callSid;
    this.tenantId = config.tenantId;
    this.protocol = config.protocol;
    this.socket = config.socket;
    this.customParameters = config.customParameters || {};
    this.mediaFormat = config.mediaFormat || {
      encoding: 'audio/x-mulaw',
      sampleRate: 8000,
      channels: 1,
    };
    this.vadConfig = {
      enabled: config.vadConfig?.enabled ?? true,
      rmsThreshold: config.vadConfig?.rmsThreshold ?? 0.02,
      minPayloadLength: config.vadConfig?.minPayloadLength ?? 51,
    };
  }

  /**
   * Evaluates whether an inbound base64 audio frame contains active caller speech
   * using G.711 μ-law RMS energy thresholding (filters digital silence 0xFF/0x7F).
   */
  public detectVoiceActivity(base64Payload: string): VadDecision {
    if (!this.vadConfig.enabled || base64Payload.length < this.vadConfig.minPayloadLength) {
      return { isSpeech: false, rms: 0, payloadBytes: 0 };
    }
    const { rms, payloadBytes } = computeMulawRms(base64Payload);
    return {
      isSpeech: rms >= this.vadConfig.rmsThreshold,
      rms,
      payloadBytes,
    };
  }

  /**
   * Dispatches audio to caller over the stream.
   * Encodes audio chunk into provider-specific JSON frame.
   */
  public sendAudio(base64Payload: string): void {
    if (this.isClosed) return;
    this.isStreamingToCaller = true;
    this.outboundChunkCount++;

    if (this.protocol === 'twilio') {
      const msg: TwilioOutboundMediaMessage = {
        event: 'media',
        streamSid: this.streamSid,
        media: { payload: base64Payload },
      };
      this.socket.send(JSON.stringify(msg));
    } else {
      // FreeSWITCH / Generic JSON audio frame
      const msg = {
        event: 'media',
        streamSid: this.streamSid,
        callSid: this.callSid,
        payload: base64Payload,
      };
      this.socket.send(JSON.stringify(msg));
    }
  }

  /**
   * CRITICAL BARGE-IN INTERRUPT:
   * When caller speaks while AI is playing audio, clear the telephony provider's buffer immediately.
   * - Twilio Media Streams: dispatches `{ event: 'clear', streamSid }`
   * - FreeSWITCH ESL/WebSocket: dispatches `{ event: 'clear', command: 'uuid_break', uuid, streamSid, callSid, all: true }`
   */
  public interrupt(): void {
    if (this.isClosed) return;
    this.isStreamingToCaller = false;
    this.bargeInCount++;
    const timestampNs = process.hrtime.bigint();
    this.lastBargeInAtNs = timestampNs;

    if (this.protocol === 'twilio') {
      const msg: TwilioOutboundClearMessage = {
        event: 'clear',
        streamSid: this.streamSid,
      };
      this.socket.send(JSON.stringify(msg));
    } else if (this.protocol === 'freeswitch') {
      const msg: FreeSwitchOutboundBreakMessage = {
        event: 'clear',
        command: 'uuid_break',
        uuid: this.callSid,
        streamSid: this.streamSid,
        callSid: this.callSid,
        all: true,
      };
      this.socket.send(JSON.stringify(msg));
    } else {
      const msg = {
        event: 'clear',
        streamSid: this.streamSid,
        callSid: this.callSid,
      };
      this.socket.send(JSON.stringify(msg));
    }

    this.emit('bargeIn', {
      streamSid: this.streamSid,
      callSid: this.callSid,
      protocol: this.protocol,
      command: this.protocol === 'freeswitch' ? 'uuid_break' : 'clear',
      timestampNs,
    });
  }

  /**
   * Sends a tracking mark to detect when caller has heard a specific audio segment.
   */
  public sendMark(name: string): void {
    if (this.isClosed) return;
    if (this.protocol === 'twilio') {
      const msg: TwilioOutboundMarkMessage = {
        event: 'mark',
        streamSid: this.streamSid,
        mark: { name },
      };
      this.socket.send(JSON.stringify(msg));
    }
  }

  /**
   * Internal ingestion of inbound media chunk from caller.
   */
  public handleInboundMedia(payload: string, track: string = 'inbound'): VadDecision {
    if (this.isClosed) {
      return { isSpeech: false, rms: 0, payloadBytes: 0 };
    }
    this.inboundChunkCount++;

    let vad: VadDecision = { isSpeech: false, rms: 0, payloadBytes: 0 };

    // If caller produces voice-active speech while we are actively streaming outbound audio,
    // trigger immediate barge-in interruption!
    if (this.isStreamingToCaller) {
      vad = this.detectVoiceActivity(payload);
      if (vad.isSpeech) {
        this.lastVadDetectedAtNs = process.hrtime.bigint();
        this.interrupt();
      }
    }

    this.emit('audio', {
      payload,
      track,
      streamSid: this.streamSid,
      callSid: this.callSid,
      chunkIndex: this.inboundChunkCount,
      vad,
    });

    return vad;
  }

  public getStats() {
    return {
      streamSid: this.streamSid,
      callSid: this.callSid,
      tenantId: this.tenantId,
      protocol: this.protocol,
      inboundChunkCount: this.inboundChunkCount,
      outboundChunkCount: this.outboundChunkCount,
      bargeInCount: this.bargeInCount,
      lastVadDetectedAtNs: this.lastVadDetectedAtNs,
      lastBargeInAtNs: this.lastBargeInAtNs,
      isStreamingToCaller: this.isStreamingToCaller,
      isClosed: this.isClosed,
    };
  }

  public close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.isStreamingToCaller = false;
    this.emit('close', { streamSid: this.streamSid, callSid: this.callSid });
  }
}

export class MediaStreamGateway extends EventEmitter {
  private activeSessions: Map<string, MediaStreamSession> = new Map();

  /**
   * Handles an incoming raw text message from a WebSocket client
   * (supports both Twilio Media Streams and FreeSWITCH ESL/WebSocket audio forks).
   */
  public handleMessage(socket: WebSocketLike, rawMessage: string): MediaStreamSession | null {
    let parsed: any;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return null;
    }

    const event = parsed.event;

    // Twilio / FreeSWITCH Connection Handshake
    if (event === 'connected') {
      this.emit('connected', { protocol: parsed.protocol, version: parsed.version });
      return null;
    }

    // FreeSWITCH ESL / mod_audio_fork WebSocket Start
    if (event === 'freeswitch.start') {
      const start = (parsed.start || parsed) as FreeSwitchStartPayload;
      const streamSid = start.streamSid || start.uuid;
      const callSid = start.uuid || start.streamSid;
      if (!streamSid || !callSid) return null;

      const tenantId =
        start.customParameters?.tenantId ||
        start.tenantId ||
        parsed.tenantId ||
        'default_tenant';

      const session = new MediaStreamSession({
        streamSid,
        callSid,
        tenantId,
        protocol: 'freeswitch',
        socket,
        mediaFormat: start.mediaFormat,
        customParameters: start.customParameters,
      });

      this.activeSessions.set(streamSid, session);
      session.on('close', () => {
        this.activeSessions.delete(streamSid);
      });

      this.emit('sessionStart', session);
      return session;
    }

    // Twilio Protocol Start (also honors explicit freeswitch protocol hint)
    if (event === 'start') {
      const start = parsed.start as TwilioStartPayload;
      if (!start) return null;

      const tenantId =
        start.customParameters?.tenantId ||
        parsed.tenantId ||
        'default_tenant';

      const resolvedProtocol: StreamProtocol =
        parsed.protocol === 'freeswitch' || start.customParameters?.protocol === 'freeswitch'
          ? 'freeswitch'
          : 'twilio';

      const session = new MediaStreamSession({
        streamSid: start.streamSid,
        callSid: start.callSid,
        tenantId,
        protocol: resolvedProtocol,
        socket,
        mediaFormat: start.mediaFormat,
        customParameters: start.customParameters,
      });

      this.activeSessions.set(start.streamSid, session);
      session.on('close', () => {
        this.activeSessions.delete(start.streamSid);
      });

      this.emit('sessionStart', session);
      return session;
    }

    // Existing session routing
    const streamSid = parsed.streamSid || parsed.uuid;
    const session = streamSid ? this.activeSessions.get(streamSid) : null;

    if (!session) {
      return null;
    }

    if ((event === 'media' || event === 'freeswitch.media') && (parsed.media?.payload || parsed.payload)) {
      const payload = parsed.media?.payload || parsed.payload;
      const track = parsed.media?.track || 'inbound';
      session.handleInboundMedia(payload, track);
    } else if (event === 'mark' && parsed.mark?.name) {
      session.emit('markReceived', parsed.mark.name);
    } else if (event === 'stop' || event === 'freeswitch.stop') {
      session.close();
      this.emit('sessionStop', session);
    }

    return session;
  }

  public getSession(streamSid: string): MediaStreamSession | undefined {
    return this.activeSessions.get(streamSid);
  }

  public getActiveCount(): number {
    return this.activeSessions.size;
  }

  public closeAll(): void {
    for (const session of this.activeSessions.values()) {
      session.close();
    }
    this.activeSessions.clear();
  }
}
