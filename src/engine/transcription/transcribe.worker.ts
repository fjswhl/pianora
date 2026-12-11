/**
 * Dedicated Web Worker for Pianora on-device audio transcription
 * (MuScriptor-small Q4_32 & MuScriptor-medium Q4_32).
 *
 * Supports two workflows:
 *  1. `transcribe_file`: High-throughput batched decoding for uploaded audio/video files.
 *  2. `live_start` / `live_chunk` / `live_finish`: Real-time 5-second streaming B=1 decoding
 *     with `prelude_forcing` (tie prologue teacher forcing) across live mic/system chunks.
 *
 * Loads quantized weights through Pianora's `downloadBytes(releaseUrl(...))`
 * pipeline (automatically using 2 MiB SHA-256 verified gzipped packs + Cache API in production
 * and direct local/R2 fetch in development).
 */

import {
  transcriberReleases,
  releaseUrl,
  type TranscriberVariant,
} from '../assetRelease';
import { downloadBytes } from '../download';
import { buildMidiBytes, type TranscribedNote } from './midiWriter';
import {
  buildMT3Vocab,
  forbiddenTokenIds,
  FRAME_RATE,
  instrumentForProgram,
  MT3_FULL_PLUS_GROUP_NAMES,
  OpenNoteTracker,
  programForInstrument,
  tieSectionTokenIds,
  type MT3Vocab,
  type NoteAction,
} from './mt3';
import {
  DECODE_CHAIN,
  MAX_SEQ,
  MuScriptorWebGPU,
  type WgpuQ4Meta,
} from './webgpuEngine';

const SEGMENT_SAMPLES = 16000 * 5; // 80,000 samples (5.0s @ 16kHz)
const MAX_GEN_LEN = 512;
const SILENCE_RMS_THRESHOLD = 0.0025;

let engine: MuScriptorWebGPU | null = null;
let loadedVariant: TranscriberVariant | null = null;
let loadPromise: Promise<MuScriptorWebGPU> | null = null;
let loadingVariant: TranscriberVariant | null = null;
const vocab: MT3Vocab = buildMT3Vocab();
let activeJobId = 0;

function variantLabel(variant: TranscriberVariant): string {
  return variant === 'medium' ? 'MuScriptor-medium Q4' : 'MuScriptor-small Q4';
}

function singleInstrumentProgram(instruments: string[]): number | null {
  if (instruments.length === 1 && instruments[0] !== 'drums') {
    return programForInstrument(instruments[0]);
  }
  return null;
}

function normalizeVariant(v: unknown): TranscriberVariant {
  return v === 'medium' ? 'medium' : 'small';
}

function post(msg: unknown, transfer?: Transferable[]) {
  (self as unknown as Worker).postMessage(msg, transfer ?? []);
}

async function ensureLoaded(variant: TranscriberVariant): Promise<MuScriptorWebGPU> {
  if (engine && loadedVariant === variant) return engine;
  if (loadPromise && loadingVariant === variant) return loadPromise;

  if (loadPromise && loadingVariant !== variant) {
    await loadPromise.catch(() => {});
  }

  if (engine && loadedVariant !== variant) {
    engine.destroy();
    engine = null;
    loadedVariant = null;
  }

  loadingVariant = variant;
  const label = variantLabel(variant);
  loadPromise = (async () => {
    try {
      post({
        type: 'model_status',
        variant,
        phase: 'loading',
        progress: 0.02,
        message: `正在加载 ${label} 模型配置…`,
      });
      const release = transcriberReleases[variant];
      const metaMod = await release.meta();
      const meta = (metaMod.default ?? metaMod) as WgpuQ4Meta;

      const url = releaseUrl(release.model);
      const weightsBytes = await downloadBytes(url, (loaded, total) => {
        const frac = total > 0 ? loaded / total : 0;
        post({
          type: 'model_status',
          variant,
          phase: 'loading',
          progress: 0.05 + frac * 0.85,
          loadedMb: Number((loaded / 1048576).toFixed(1)),
          totalMb: Number((total / 1048576).toFixed(1)),
          message: `正在加载 ${label} (${(loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)…`,
        });
      });

      post({
        type: 'model_status',
        variant,
        phase: 'loading',
        progress: 0.93,
        message: `正在初始化 ${label} WebGPU 引擎…`,
      });

      const created = await MuScriptorWebGPU.create(meta, weightsBytes.buffer);
      engine = created;
      loadedVariant = variant;
      post({
        type: 'model_status',
        variant,
        phase: 'ready',
        progress: 1,
        adapter: created.adapterName,
        maxBatch: created.maxBatch,
        message: `${label} 已就绪 (WebGPU · ${created.adapterName})`,
      });
      return created;
    } catch (err) {
      loadPromise = null;
      loadingVariant = null;
      const msg = err instanceof Error ? err.message : String(err);
      post({ type: 'model_status', variant, phase: 'error', progress: 0, message: msg });
      throw err;
    }
  })();

  return loadPromise;
}

// ---------------------------------------------------------------------------
// Shared Note Emitter Helper
// ---------------------------------------------------------------------------

interface NoteCollector {
  finishedNotes: TranscribedNote[];
  emitActions: (actions: NoteAction[]) => void;
}

function createCollector(jobId: number): NoteCollector {
  const openStartMap = new Map<string, { index: number; pitch: number; start: number; instrument: string }>();
  const finishedNotes: TranscribedNote[] = [];
  let nextIndex = 0;

  const emitActions = (actions: NoteAction[]) => {
    const batchOut: Array<
      | { type: 'start'; pitch: number; start: number; index: number; instrument: string }
      | { type: 'end'; end: number; index: number }
    > = [];
    for (const act of actions) {
      if (act.kind === 'drum') {
        const idx = nextIndex++;
        batchOut.push({ type: 'start', pitch: act.pitch, start: act.time, index: idx, instrument: 'drums' });
        batchOut.push({ type: 'end', end: act.time + 0.01, index: idx });
        finishedNotes.push({ instrument: 'drums', pitch: act.pitch, start: act.time, end: act.time + 0.01 });
      } else if (act.kind === 'start') {
        const idx = nextIndex++;
        const inst = instrumentForProgram(act.program);
        openStartMap.set(`${act.program}:${act.pitch}`, { index: idx, pitch: act.pitch, start: act.time, instrument: inst });
        batchOut.push({ type: 'start', pitch: act.pitch, start: act.time, index: idx, instrument: inst });
      } else if (act.kind === 'end') {
        const k = `${act.program}:${act.pitch}`;
        const st = openStartMap.get(k);
        if (!st) continue;
        openStartMap.delete(k);
        batchOut.push({ type: 'end', end: act.time, index: st.index });
        finishedNotes.push({ instrument: st.instrument, pitch: st.pitch, start: st.start, end: act.time });
      }
    }
    if (batchOut.length > 0) {
      post({ type: 'notes', jobId, events: batchOut });
    }
  };

  return { finishedNotes, emitActions };
}

// ---------------------------------------------------------------------------
// Workflow 1: Batched B=4 Audio File Transcription
// ---------------------------------------------------------------------------

async function runFileTranscription(
  jobId: number,
  variant: TranscriberVariant,
  pcm16k: Float32Array,
  instruments: string[],
  bpm: number | null,
  timeSigNum: number,
  timeSigDen: number,
  pianoOnly: boolean,
): Promise<void> {
  const gpu = await ensureLoaded(variant);
  if (jobId !== activeJobId) return;

  const numChunks = Math.max(1, Math.ceil(pcm16k.length / SEGMENT_SAMPLES));
  const instGroupIds = instruments
    .map((n) => MT3_FULL_PLUS_GROUP_NAMES[n])
    .filter((id) => id !== undefined);
  const forbidden = forbiddenTokenIds(vocab, instruments);
  gpu.setForbiddenMask(forbidden);

  const defaultProgram = singleInstrumentProgram(instruments);
  const decodeTracker = new OpenNoteTracker(vocab, FRAME_RATE, defaultProgram);
  const { finishedNotes, emitActions } = createCollector(jobId);
  const eosId = gpu.meta.eos_token_id;
  const initTok = gpu.meta.initial_token_id;
  const maxBatch = gpu.maxBatch;
  const chunkBuf = new Float32Array(SEGMENT_SAMPLES);

  post({ type: 'progress', jobId, completed: 0, total: numChunks });
  const t0 = performance.now();
  let totalTokens = 0;

  const makeBoundary = (chunkIndex: number) => ({
    seekTime: chunkIndex * 5.0,
    nextSeekTime: chunkIndex + 1 < numChunks ? (chunkIndex + 1) * 5.0 : null,
  });

  for (let batchStart = 0; batchStart < numChunks; batchStart += maxBatch) {
    if (jobId !== activeJobId) return;
    const B = Math.min(maxBatch, numChunks - batchStart);

    const seedTokens = new Uint32Array(B);
    let nextPos = 0;
    for (let b = 0; b < B; b++) {
      if (jobId !== activeJobId) return;
      const c = batchStart + b;
      const startSample = c * SEGMENT_SAMPLES;
      const endSample = Math.min(pcm16k.length, startSample + SEGMENT_SAMPLES);
      chunkBuf.fill(0);
      chunkBuf.set(pcm16k.subarray(startSample, endSample), 0);

      const res = await gpu.prefillChunk(chunkBuf, instGroupIds, [initTok], b);
      seedTokens[b] = res.firstToken;
      nextPos = res.nextPos;
    }

    const buffers: number[][] = Array.from({ length: B }, () => []);
    const done: boolean[] = Array(B).fill(false);
    const noShiftStreak: number[] = Array(B).fill(0);
    let active = 0;

    emitActions(decodeTracker.feedBoundary(makeBoundary(batchStart)));

    const processRow = (rowTokens: ArrayLike<number>) => {
      for (let j = 0; j < B; j++) {
        if (done[j]) continue;
        const tok = rowTokens[j];
        totalTokens++;
        if (tok === eosId) {
          done[j] = true;
        } else {
          const evType = vocab.events[tok]?.type;
          if (evType === 'shift') {
            noShiftStreak[j] = 0;
          } else {
            noShiftStreak[j]++;
            if (noShiftStreak[j] > 80) {
              done[j] = true;
              continue;
            }
          }
          if (j === active) {
            emitActions(decodeTracker.feedToken(tok));
          } else {
            buffers[j].push(tok);
          }
        }
      }
      while (active < B && done[active]) {
        active++;
        if (active < B) {
          emitActions(decodeTracker.feedBoundary(makeBoundary(batchStart + active)));
          for (const tok of buffers[active]) emitActions(decodeTracker.feedToken(tok));
          buffers[active] = [];
        }
      }
    };

    processRow(seedTokens);

    let pos = nextPos;
    let generatedSteps = 1;
    const lastToks = new Uint32Array(seedTokens);

    while (!done.every(Boolean) && generatedSteps < MAX_GEN_LEN && pos < MAX_SEQ - 1) {
      if (jobId !== activeJobId) return;
      const steps = Math.min(DECODE_CHAIN, MAX_GEN_LEN - generatedSteps, MAX_SEQ - 1 - pos);
      if (steps <= 0) break;

      const out = await gpu.decodeBatchChained(lastToks, pos, steps, B);
      for (let s = 0; s < steps; s++) {
        const row = out.subarray(s * B, (s + 1) * B);
        lastToks.set(row);
        pos++;
        generatedSteps++;
        processRow(row);
        if (done.every(Boolean)) break;
      }
    }

    for (let j = active + 1; j < B; j++) {
      emitActions(decodeTracker.feedBoundary(makeBoundary(batchStart + j)));
      for (const tok of buffers[j]) emitActions(decodeTracker.feedToken(tok));
      buffers[j] = [];
    }

    post({ type: 'progress', jobId, completed: batchStart + B, total: numChunks });
  }

  if (jobId !== activeJobId) return;
  emitActions(decodeTracker.finish());

  const elapsedSec = (performance.now() - t0) / 1000;
  const { bytes, bpm: resolvedBpm, noteCount } = buildMidiBytes(finishedNotes, {
    bpm,
    timeSigNum,
    timeSigDen,
    pianoOnly,
  });

  post(
    {
      type: 'complete',
      jobId,
      variant,
      midiBytes: bytes,
      bpm: resolvedBpm,
      noteCount,
      elapsedSec,
      tokens: totalTokens,
      adapter: gpu.adapterName,
    },
    [bytes.buffer],
  );
}

// ---------------------------------------------------------------------------
// Workflow 2: Live Microphone Streaming (B=1 + prelude_forcing per 5s chunk)
// ---------------------------------------------------------------------------

interface LiveSessionState {
  jobId: number;
  variant: TranscriberVariant;
  instGroupIds: number[];
  bpm: number | null;
  timeSigNum: number;
  timeSigDen: number;
  pianoOnly: boolean;
  forceTracker: OpenNoteTracker;
  decodeTracker: OpenNoteTracker;
  collector: NoteCollector;
  queue: Array<{ pcm16k: Float32Array; chunkIndex: number; rms: number }>;
  finishing: boolean;
  processing: boolean;
  processedChunks: number;
  startedAt: number;
  totalTokens: number;
}

let liveSession: LiveSessionState | null = null;

async function drainLiveQueue(): Promise<void> {
  const s = liveSession;
  if (!s || s.processing) return;
  s.processing = true;

  try {
    const gpu = await ensureLoaded(s.variant);
    const eosId = gpu.meta.eos_token_id;
    const initTok = gpu.meta.initial_token_id;

    while (liveSession === s && s.queue.length > 0) {
      const item = s.queue.shift()!;
      const boundary = {
        seekTime: item.chunkIndex * 5.0,
        nextSeekTime: (item.chunkIndex + 1) * 5.0,
      };

      s.forceTracker.feedBoundary(boundary);
      s.collector.emitActions(s.decodeTracker.feedBoundary(boundary));

      // Skip near-silent chunks to save battery and prevent room-noise hallucinations
      if (item.rms < SILENCE_RMS_THRESHOLD) {
        const tieOnly = [vocab.tieId];
        for (const t of tieOnly) {
          s.forceTracker.feedToken(t);
          s.collector.emitActions(s.decodeTracker.feedToken(t));
        }
        s.processedChunks++;
        post({
          type: 'live_progress',
          jobId: s.jobId,
          processed: s.processedChunks,
          queued: s.queue.length,
        });
        continue;
      }

      const promptTokens: number[] = [initTok];
      if (item.chunkIndex > 0) {
        const tieTokens = tieSectionTokenIds(vocab, s.forceTracker.openKeys());
        for (const t of tieTokens) {
          promptTokens.push(t);
          s.forceTracker.feedToken(t);
          s.collector.emitActions(s.decodeTracker.feedToken(t));
        }
      }

      const { firstToken, nextPos } = await gpu.prefillChunk(item.pcm16k, s.instGroupIds, promptTokens, 0);
      if (liveSession !== s) return;

      s.totalTokens++;
      let hitEos = firstToken === eosId;
      let lastTok = firstToken;
      let pos = nextPos;
      let generated = 1;
      let noShiftStreak = 0;

      if (!hitEos) {
        s.forceTracker.feedToken(firstToken);
        s.collector.emitActions(s.decodeTracker.feedToken(firstToken));
      }

      const seed = new Uint32Array(1);
      while (liveSession === s && !hitEos && generated < MAX_GEN_LEN && pos < MAX_SEQ - 1) {
        const steps = Math.min(DECODE_CHAIN, MAX_GEN_LEN - generated, MAX_SEQ - 1 - pos);
        if (steps <= 0) break;
        seed[0] = lastTok;
        const batch = await gpu.decodeBatchChained(seed, pos, steps, 1);
        for (let i = 0; i < batch.length; i++) {
          const tok = batch[i];
          s.totalTokens++;
          generated++;
          pos++;
          lastTok = tok;
          if (tok === eosId) {
            hitEos = true;
            break;
          }
          const evType = vocab.events[tok]?.type;
          if (evType === 'shift') noShiftStreak = 0;
          else if (++noShiftStreak > 80) {
            hitEos = true;
            break;
          }
          s.forceTracker.feedToken(tok);
          s.collector.emitActions(s.decodeTracker.feedToken(tok));
        }
      }

      s.processedChunks++;
      post({
        type: 'live_progress',
        jobId: s.jobId,
        processed: s.processedChunks,
        queued: s.queue.length,
      });
    }

    if (liveSession === s && s.finishing && s.queue.length === 0) {
      s.collector.emitActions(s.decodeTracker.finish());
      const elapsedSec = (performance.now() - s.startedAt) / 1000;
      const { bytes, bpm: resolvedBpm, noteCount } = buildMidiBytes(s.collector.finishedNotes, {
        bpm: s.bpm,
        timeSigNum: s.timeSigNum,
        timeSigDen: s.timeSigDen,
        pianoOnly: s.pianoOnly,
      });
      const finishedJobId = s.jobId;
      const finishedVariant = s.variant;
      const totalTokens = s.totalTokens;
      liveSession = null;
      post(
        {
          type: 'complete',
          jobId: finishedJobId,
          variant: finishedVariant,
          midiBytes: bytes,
          bpm: resolvedBpm,
          noteCount,
          elapsedSec,
          tokens: totalTokens,
          adapter: gpu.adapterName,
        },
        [bytes.buffer],
      );
    }
  } catch (err) {
    if (liveSession === s) {
      const msg = err instanceof Error ? err.message : String(err);
      liveSession = null;
      post({ type: 'error', jobId: s.jobId, message: msg });
    }
  } finally {
    if (liveSession === s) s.processing = false;
  }
}

// ---------------------------------------------------------------------------
// Message Dispatcher
// ---------------------------------------------------------------------------

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data;
  if (msg.type === 'preload') {
    await ensureLoaded(normalizeVariant(msg.variant)).catch(() => {});
  } else if (msg.type === 'abort') {
    activeJobId++;
    liveSession = null;
  } else if (msg.type === 'transcribe_file') {
    liveSession = null;
    const jobId = ++activeJobId;
    const variant = normalizeVariant(msg.variant);
    post({ type: 'accepted', jobId });
    try {
      await runFileTranscription(
        jobId,
        variant,
        msg.pcm16k as Float32Array,
        (msg.instruments as string[]) ?? ['acoustic_piano'],
        (msg.bpm as number | null) ?? null,
        (msg.timeSigNum as number) ?? 4,
        (msg.timeSigDen as number) ?? 4,
        Boolean(msg.pianoOnly ?? true),
      );
    } catch (err) {
      if (jobId === activeJobId) {
        post({ type: 'error', jobId, message: err instanceof Error ? err.message : String(err) });
      }
    }
  } else if (msg.type === 'live_start') {
    const jobId = ++activeJobId;
    const variant = normalizeVariant(msg.variant);
    const instruments = (msg.instruments as string[]) ?? ['acoustic_piano'];
    const instGroupIds = instruments
      .map((n) => MT3_FULL_PLUS_GROUP_NAMES[n])
      .filter((id) => id !== undefined);
    try {
      const gpu = await ensureLoaded(variant);
      gpu.setForbiddenMask(forbiddenTokenIds(vocab, instruments));
      const defaultProgram = singleInstrumentProgram(instruments);
      liveSession = {
        jobId,
        variant,
        instGroupIds,
        bpm: (msg.bpm as number | null) ?? null,
        timeSigNum: (msg.timeSigNum as number) ?? 4,
        timeSigDen: (msg.timeSigDen as number) ?? 4,
        pianoOnly: Boolean(msg.pianoOnly ?? true),
        forceTracker: new OpenNoteTracker(vocab, FRAME_RATE, defaultProgram),
        decodeTracker: new OpenNoteTracker(vocab, FRAME_RATE, defaultProgram),
        collector: createCollector(jobId),
        queue: [],
        finishing: false,
        processing: false,
        processedChunks: 0,
        startedAt: performance.now(),
        totalTokens: 0,
      };
      post({ type: 'live_ready', jobId });
    } catch (err) {
      post({ type: 'error', jobId, message: err instanceof Error ? err.message : String(err) });
    }
  } else if (msg.type === 'live_chunk') {
    if (!liveSession) return;
    liveSession.queue.push({
      pcm16k: msg.pcm16k as Float32Array,
      chunkIndex: msg.chunkIndex as number,
      rms: msg.rms as number,
    });
    post({
      type: 'live_progress',
      jobId: liveSession.jobId,
      processed: liveSession.processedChunks,
      queued: liveSession.queue.length,
    });
    void drainLiveQueue();
  } else if (msg.type === 'live_finish') {
    if (!liveSession) return;
    liveSession.finishing = true;
    void drainLiveQueue();
  }
};
