/**
 * Main-thread client for Pianora's on-device audio transcription (upload + live mic).
 */

import TranscribeWorker from './transcribe.worker?worker';
import type { TranscriberVariant } from '../assetRelease';
import {
  LiveMicCapture,
  supportsSystemAudioCapture,
  type CaptureSource,
} from './micCapture';

export { supportsSystemAudioCapture, type CaptureSource, type TranscriberVariant };

export const TRANSCRIBER_MODELS: Record<
  TranscriberVariant,
  { label: string; shortLabel: string; sizeMb: number }
> = {
  small: { label: 'MuScriptor-small Q4', shortLabel: 'Small Q4', sizeMb: 58 },
  medium: { label: 'MuScriptor-medium Q4', shortLabel: 'Medium Q4', sizeMb: 168 },
};

export interface TranscriberModelStatus {
  variant: TranscriberVariant;
  phase: 'idle' | 'loading' | 'ready' | 'error';
  progress: number;
  adapter?: string;
  maxBatch?: number;
  message: string;
}

export interface LiveNoteEvent {
  type: 'start' | 'end';
  pitch?: number;
  start?: number;
  end?: number;
  index: number;
  instrument?: string;
}

export interface TranscriptionDoneResult {
  variant: TranscriberVariant;
  midiFile: File;
  midiBytes: Uint8Array<ArrayBuffer>;
  bpm: number;
  noteCount: number;
  elapsedSec: number;
  tokens: number;
  adapter: string;
}

export type TranscriptionTrackMode = 'piano_only' | 'all_to_piano' | 'multi_instrument';

export interface TranscribeOptions {
  variant?: TranscriberVariant;
  trackMode: TranscriptionTrackMode;
  bpm: number | null;
  timeSigNum: number;
  timeSigDen: number;
  onNotes?: (events: LiveNoteEvent[]) => void;
  onProgress?: (completed: number, total: number) => void;
}

let worker: Worker | null = null;
let status: TranscriberModelStatus = {
  variant: 'small',
  phase: 'idle',
  progress: 0,
  message: '点击开始时将按需加载离线扒谱模型',
};
const statusListeners = new Set<(s: TranscriberModelStatus) => void>();

type ActiveCallbacks = {
  onNotes?: (events: LiveNoteEvent[]) => void;
  onProgress?: (completed: number, total: number) => void;
  onLiveProgress?: (processed: number, queued: number) => void;
  onLiveReady?: () => void;
  onComplete: (res: TranscriptionDoneResult) => void;
  onError: (msg: string) => void;
  filename: string;
};

let activeCb: ActiveCallbacks | null = null;

function setStatus(next: TranscriberModelStatus) {
  status = next;
  for (const fn of statusListeners) fn(status);
}

function getWorker(): Worker {
  if (worker) return worker;
  worker = new TranscribeWorker();
  worker.onmessage = (e: MessageEvent) => {
    const msg = e.data;
    if (msg.type === 'model_status') {
      setStatus({
        variant: msg.variant === 'medium' ? 'medium' : 'small',
        phase: msg.phase,
        progress: msg.progress ?? 0,
        adapter: msg.adapter,
        maxBatch: msg.maxBatch,
        message: msg.message ?? '',
      });
    } else if (msg.type === 'notes') {
      activeCb?.onNotes?.(msg.events as LiveNoteEvent[]);
    } else if (msg.type === 'progress') {
      activeCb?.onProgress?.(msg.completed, msg.total);
    } else if (msg.type === 'live_progress') {
      activeCb?.onLiveProgress?.(msg.processed, msg.queued);
    } else if (msg.type === 'live_ready') {
      activeCb?.onLiveReady?.();
    } else if (msg.type === 'complete') {
      const cb = activeCb;
      activeCb = null;
      if (!cb) return;
      const bytes = msg.midiBytes as Uint8Array<ArrayBuffer>;
      const midiFile = new File([bytes], cb.filename, { type: 'audio/midi' });
      cb.onComplete({
        variant: msg.variant === 'medium' ? 'medium' : 'small',
        midiFile,
        midiBytes: bytes,
        bpm: msg.bpm,
        noteCount: msg.noteCount,
        elapsedSec: msg.elapsedSec,
        tokens: msg.tokens,
        adapter: msg.adapter,
      });
    } else if (msg.type === 'error') {
      const cb = activeCb;
      activeCb = null;
      cb?.onError(msg.message || '音频扒谱失败');
    }
  };
  worker.onerror = (err) => {
    const msg = err.message || '扒谱引擎异常退出（可能是设备内存不足，请尝试切换回 Small 模型）';
    try {
      worker?.terminate();
    } catch {
      // Ignore termination errors
    }
    worker = null;
    setStatus({ variant: status.variant, phase: 'error', progress: 0, message: msg });
    const cb = activeCb;
    activeCb = null;
    cb?.onError(msg);
  };
  return worker;
}

export function subscribeTranscriberStatus(cb: (s: TranscriberModelStatus) => void): () => void {
  statusListeners.add(cb);
  cb(status);
  return () => {
    statusListeners.delete(cb);
  };
}

export function preloadTranscriberModel(variant: TranscriberVariant = 'small'): void {
  const w = getWorker();
  if ((status.phase === 'ready' || status.phase === 'loading') && status.variant === variant) {
    return;
  }
  const info = TRANSCRIBER_MODELS[variant];
  setStatus({ variant, phase: 'loading', progress: 0, message: `正在准备 ${info.label}…` });
  w.postMessage({ type: 'preload', variant });
}

export function abortTranscription(): void {
  activeCb = null;
  worker?.postMessage({ type: 'abort' });
}

/** Decode any browser-supported audio or video file (MP3/WAV/OGG/M4A/FLAC/MP4/MOV) to 16 kHz mono PCM. */
export async function decodeAudioFileTo16k(file: File): Promise<{ pcm16k: Float32Array; durationSec: number }> {
  const ab = await file.arrayBuffer();
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    let decoded: AudioBuffer;
    try {
      decoded = await ctx.decodeAudioData(ab.slice(0));
    } catch {
      throw new Error('无法解析该文件的音轨，请确认音频或录屏视频包含声音且格式受浏览器支持。');
    }
    const targetLen = Math.max(1, Math.ceil(decoded.duration * 16000));
    const offline = new OfflineAudioContext(1, targetLen, 16000);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return {
      pcm16k: new Float32Array(rendered.getChannelData(0)),
      durationSec: decoded.duration,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** Transcribe an uploaded audio File completely locally in the browser. */
export async function transcribeAudioFile(
  file: File,
  opts: TranscribeOptions,
): Promise<TranscriptionDoneResult> {
  const w = getWorker();
  const { pcm16k } = await decodeAudioFileTo16k(file);
  const baseName = file.name.replace(/\.[^/.]+$/, '') || 'transcribed';
  const instruments = opts.trackMode === 'piano_only' ? ['acoustic_piano'] : [];
  const pianoOnly = opts.trackMode !== 'multi_instrument';

  return new Promise<TranscriptionDoneResult>((resolve, reject) => {
    activeCb = {
      filename: `${baseName}.mid`,
      onNotes: opts.onNotes,
      onProgress: opts.onProgress,
      onComplete: resolve,
      onError: (msg) => reject(new Error(msg)),
    };
    w.postMessage(
      {
        type: 'transcribe_file',
        variant: opts.variant ?? 'small',
        pcm16k,
        instruments,
        bpm: opts.bpm,
        timeSigNum: opts.timeSigNum,
        timeSigDen: opts.timeSigDen,
        pianoOnly,
      },
      [pcm16k.buffer],
    );
  });
}

export interface LiveSessionController {
  stopAndFinish: () => Promise<TranscriptionDoneResult>;
  cancel: () => Promise<void>;
}

/** Start a real-time microphone or desktop system/tab audio streaming transcription session. */
export async function startLiveRecordingTranscription(opts: {
  variant?: TranscriberVariant;
  source?: CaptureSource;
  trackMode: TranscriptionTrackMode;
  bpm: number | null;
  timeSigNum: number;
  timeSigDen: number;
  metronomeEnabled: boolean;
  onLevel?: (rms: number) => void;
  onElapsed?: (seconds: number) => void;
  onExternalStop?: () => void;
  onNotes?: (events: LiveNoteEvent[]) => void;
  onLiveProgress?: (processed: number, queued: number) => void;
}): Promise<LiveSessionController> {
  const w = getWorker();
  const instruments = opts.trackMode === 'piano_only' ? ['acoustic_piano'] : [];
  const pianoOnly = opts.trackMode !== 'multi_instrument';
  const source: CaptureSource = opts.source ?? 'mic';

  let resolveComplete!: (res: TranscriptionDoneResult) => void;
  let rejectComplete!: (err: Error) => void;
  const donePromise = new Promise<TranscriptionDoneResult>((resolve, reject) => {
    resolveComplete = resolve;
    rejectComplete = reject;
  });

  // 1. Initialize worker live session (loads model first if not cached yet)
  const prefix = source === 'system' ? 'system-audio' : 'live-recording';
  await new Promise<void>((resolve, reject) => {
    activeCb = {
      filename: `${prefix}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.mid`,
      onNotes: opts.onNotes,
      onLiveProgress: opts.onLiveProgress,
      onLiveReady: resolve,
      onComplete: resolveComplete,
      onError: (msg) => {
        const e = new Error(msg);
        reject(e);
        rejectComplete(e);
      },
    };
    w.postMessage({
      type: 'live_start',
      variant: opts.variant ?? 'small',
      instruments,
      bpm: opts.bpm,
      timeSigNum: opts.timeSigNum,
      timeSigDen: opts.timeSigDen,
      pianoOnly,
    });
  });

  // 2. Start microphone or desktop tab/system audio AudioWorklet capture
  const mic = new LiveMicCapture({
    source,
    metronomeEnabled: opts.metronomeEnabled,
    bpm: opts.bpm ?? 100,
    beatsPerBar: opts.timeSigNum,
    onLevel: opts.onLevel,
    onElapsed: opts.onElapsed,
    onExternalStop: opts.onExternalStop,
    onChunk: (pcm16k, chunkIndex, rms) => {
      w.postMessage({ type: 'live_chunk', pcm16k, chunkIndex, rms }, [pcm16k.buffer]);
    },
  });

  try {
    await mic.start();
  } catch (err) {
    abortTranscription();
    throw err;
  }

  return {
    async stopAndFinish() {
      const { chunksEmitted } = await mic.stop();
      if (chunksEmitted === 0) {
        abortTranscription();
        throw new Error('录音时间过短，未采集到有效音频。');
      }
      w.postMessage({ type: 'live_finish' });
      return donePromise;
    },
    async cancel() {
      await mic.stop();
      abortTranscription();
    },
  };
}
