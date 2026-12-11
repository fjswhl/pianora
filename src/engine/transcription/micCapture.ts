/**
 * Live microphone capture for Pianora real-time piano transcription.
 *
 * - Disables echoCancellation, noiseSuppression, and autoGainControl so
 *   WebRTC voice DSP never strips piano harmonics or sustain tails.
 * - Uses AudioWorklet (`/audio/pcm_recorder_worklet.js`) with ScriptProcessor fallback.
 * - Resamples device sample rate (44.1 / 48 kHz) to 16 kHz mono in real time.
 * - Emits exact 5.0-second (80,000-sample) chunks for MuScriptor live streaming,
 *   plus a final zero-padded tail chunk on stop().
 * - Optional WebAudio woodblock metronome + Screen WakeLock for mobile stability.
 */

const TARGET_SR = 16000;
const CHUNK_SAMPLES = TARGET_SR * 5; // 80,000 samples (5.0 s)

export type CaptureSource = 'mic' | 'system';

/** Desktop Chrome/Edge support tab/system audio capture via getDisplayMedia; mobile browsers do not. */
export function supportsSystemAudioCapture(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) return false;
  return typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

export interface MicCaptureOptions {
  source?: CaptureSource;
  metronomeEnabled?: boolean;
  bpm?: number;
  beatsPerBar?: number;
  onLevel?: (rms: number) => void;
  onElapsed?: (seconds: number) => void;
  onExternalStop?: () => void;
  onChunk: (pcm16k: Float32Array, chunkIndex: number, rms: number) => void;
}

export class LiveMicCapture {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private wakeLock: { release(): Promise<void> } | null = null;
  private metroTimer = 0;
  private metroBeat = 0;

  private pending = new Float32Array(CHUNK_SAMPLES);
  private pendingOffset = 0;
  private chunkIndex = 0;
  private totalSamples16k = 0;
  private resampleFrac = 0;
  private lastSample = 0;
  private active = false;
  private opts: MicCaptureOptions;

  constructor(opts: MicCaptureOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    const source: CaptureSource = this.opts.source ?? 'mic';

    if (source === 'system') {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        throw new Error('当前浏览器不支持录制标签页或系统声音。');
      }
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        } as MediaTrackConstraints,
      });
      if (displayStream.getAudioTracks().length === 0) {
        for (const tr of displayStream.getTracks()) tr.stop();
        throw new Error('未获取到系统/标签页声音，请在浏览器弹窗中勾选「共享音频」后重试。');
      }
      this.stream = displayStream;
      const handleEnded = () => {
        if (this.active) this.opts.onExternalStop?.();
      };
      for (const tr of displayStream.getTracks()) {
        tr.addEventListener('ended', handleEnded, { once: true });
      }
    } else {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('当前浏览器不支持麦克风录音（需要 HTTPS 或 localhost 环境）。');
      }
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new AudioCtx();
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    await this.ctx.audioWorklet.addModule('/audio/pcm_recorder_worklet.js');
    // Feed only audio tracks into MediaStreamAudioSourceNode
    const audioOnlyStream = new MediaStream(this.stream.getAudioTracks());
    this.sourceNode = this.ctx.createMediaStreamSource(audioOnlyStream);
    this.workletNode = new AudioWorkletNode(this.ctx, 'pianora-pcm-recorder');

    const srcRate = this.ctx.sampleRate;
    this.active = true;
    this.pendingOffset = 0;
    this.chunkIndex = 0;
    this.totalSamples16k = 0;
    this.resampleFrac = 0;
    this.lastSample = 0;

    this.workletNode.port.onmessage = (e: MessageEvent<Float32Array>) => {
      if (!this.active) return;
      this.ingestBlock(e.data, srcRate);
    };

    // Connect source -> worklet (do not connect to destination to avoid feedback!)
    this.sourceNode.connect(this.workletNode);

    // Optional screen wake lock for mobile recording
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> };
      };
      if (nav.wakeLock) {
        this.wakeLock = await nav.wakeLock.request('screen');
      }
    } catch {
      /* ignore wake lock denial */
    }

    if (source === 'mic' && this.opts.metronomeEnabled && this.opts.bpm) {
      this.startMetronome(this.opts.bpm, this.opts.beatsPerBar ?? 4);
    }
  }

  private startMetronome(bpm: number, beatsPerBar: number) {
    this.metroBeat = 0;
    const intervalMs = Math.max(150, Math.round(60000 / Math.max(30, Math.min(240, bpm))));
    const click = () => {
      if (!this.ctx || !this.active) return;
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const isDownbeat = this.metroBeat % beatsPerBar === 0;
      this.metroBeat++;
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(isDownbeat ? 1180 : 820, now);
      gain.gain.setValueAtTime(isDownbeat ? 0.14 : 0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.05);
    };
    click();
    this.metroTimer = window.setInterval(click, intervalMs);
  }

  private ingestBlock(block: Float32Array, srcRate: number) {
    // Live RMS level for UI meter
    let sq = 0;
    for (let i = 0; i < block.length; i++) sq += block[i] * block[i];
    const rms = Math.sqrt(sq / Math.max(1, block.length));
    this.opts.onLevel?.(Math.min(1, rms * 4.5));

    // Linear-interpolated resampling srcRate -> 16000 Hz
    const step = srcRate / TARGET_SR;
    let pos = this.resampleFrac;
    while (pos < block.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 ? this.lastSample : block[idx - 1];
      const s1 = block[idx];
      const sample = s0 + (s1 - s0) * frac;

      this.pending[this.pendingOffset++] = sample;
      this.totalSamples16k++;
      if (this.pendingOffset >= CHUNK_SAMPLES) {
        this.flushChunk(false);
      }
      pos += step;
    }
    this.resampleFrac = pos - block.length;
    if (block.length > 0) this.lastSample = block[block.length - 1];

    this.opts.onElapsed?.(this.totalSamples16k / TARGET_SR);
  }

  private flushChunk(isTail: boolean) {
    if (this.pendingOffset === 0) return;
    if (isTail && this.pendingOffset < TARGET_SR * 0.25) {
      // Ignore tiny <0.25s tail after user hits Stop
      this.pendingOffset = 0;
      return;
    }
    const out = new Float32Array(CHUNK_SAMPLES);
    out.set(this.pending.subarray(0, this.pendingOffset), 0);
    let sq = 0;
    for (let i = 0; i < this.pendingOffset; i++) sq += out[i] * out[i];
    const chunkRms = Math.sqrt(sq / Math.max(1, this.pendingOffset));
    const idx = this.chunkIndex++;
    this.pendingOffset = 0;
    this.opts.onChunk(out, idx, chunkRms);
  }

  /** Stop recording, flush any remaining audio tail, and release the microphone. */
  async stop(): Promise<{ totalSeconds: number; chunksEmitted: number }> {
    this.active = false;
    if (this.metroTimer) {
      clearInterval(this.metroTimer);
      this.metroTimer = 0;
    }
    this.flushChunk(true);

    try { this.sourceNode?.disconnect(); } catch { /* ignore */ }
    try { this.workletNode?.disconnect(); } catch { /* ignore */ }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
    }
    if (this.ctx) {
      await this.ctx.close().catch(() => {});
    }
    if (this.wakeLock) {
      await this.wakeLock.release().catch(() => {});
    }
    this.stream = null;
    this.ctx = null;
    this.workletNode = null;
    this.sourceNode = null;
    this.wakeLock = null;

    return {
      totalSeconds: this.totalSamples16k / TARGET_SR,
      chunksEmitted: this.chunkIndex,
    };
  }
}
