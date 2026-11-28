import type { Midi } from '@tonejs/midi';
import type { Backend, InputNote, ModelScore, Performance, Progress, RenderRequest, ScoreMark, Update } from './types';

export function modelScore(midi: Midi, composer = '', marks?: Map<string, ScoreMark>): ModelScore {
  const ppq = midi.header.ppq;
  const notes = midi.tracks
    .flatMap((tr, track) =>
      tr.notes.map((n): InputNote => {
        const mark = marks?.get([track, n.ticks, n.midi].join('/'));
        const meter = midi.header.timeSignatures.filter((s) => s.ticks <= n.ticks).at(-1);
        const tempo = midi.header.tempos.filter((s) => s.ticks <= n.ticks).at(-1);
        const [numerator, denominator] = meter?.timeSignature ?? [4, 4];
        const quarter = n.ticks / ppq;
        const barLength = (numerator * 4) / denominator;
        const relative = Math.floor((quarter - (meter?.ticks ?? 0) / ppq) / barLength);
        return {
          p: n.midi,
          s: n.time,
          d: n.duration,
          v: Math.round(n.velocity * 127),
          quarter,
          length: n.durationTicks / ppq,
          voice: mark?.voice ?? track + 1,
          divisions: mark?.divisions ?? ppq,
          bar: mark?.measure ?? Math.floor(meter?.measures ?? 0) + relative,
          barStart: mark ? mark.measureStart / ppq : (meter?.ticks ?? 0) / ppq + relative * barLength,
          numerator,
          denominator,
          bpm: tempo?.bpm ?? 120,
          tempoStart: (tempo?.ticks ?? 0) / ppq,
          dynamic: mark?.dynamic ?? 0,
          dynamicStart: mark?.dynamicStart ?? 0,
          slurBeam: mark?.slurBeam ?? [],
          notation: mark?.notation ?? [],
        };
      }),
    )
    .sort((a, b) => a.quarter - b.quarter || a.p - b.p);
  if (!notes.length) throw new Error('Empty piano score');
  return {
    notes,
    composer,
    pedals: midi.tracks
      .flatMap((tr) =>
        (tr.controlChanges[64] ?? []).map((cc) => ({
          time: cc.time,
          value: Math.round(cc.value * 127),
          number: 64 as const,
        })),
      )
      .sort((a, b) => a.time - b.time),
  };
}

class BackendError extends Error {}

// A fresh worker releases backend memory on completion, retry or cancellation.
function runWorker(
  request: RenderRequest,
  backend: Backend,
  progress: Progress,
  signal: AbortSignal,
): Promise<Performance> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    const close = () => {
      worker.terminate();
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      close();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = (e) => {
      close();
      reject(new BackendError(e.message));
    };
    worker.onmessage = ({ data }: MessageEvent<Update>) => {
      if (data.status === 'progress') {
        progress(data.done, data.total, data.loading);
        return;
      }
      close();
      if (data.status === 'result') resolve(data.output);
      else reject(data.status === 'backend-error' ? new BackendError(data.message) : new Error(data.message));
    };
    worker.postMessage({ ...request, backend });
  });
}

export async function renderLocal(
  request: RenderRequest,
  progress: Progress,
  signal: AbortSignal,
  preferGPU = true,
): Promise<Performance & { backend: Backend }> {
  if (preferGPU && request.model === 'dexter' && 'gpu' in navigator && navigator.gpu) {
    try {
      const output = await runWorker(request, 'WebGPU', progress, signal);
      return { ...output, backend: 'WebGPU' };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof BackendError)) throw error;
      console.warn('DExter WebGPU unavailable; retrying the same take on WASM:', error);
    }
  }
  const output = await runWorker(request, 'WASM', progress, signal);
  return { ...output, backend: 'WASM' };
}
