/**
 * Pure-TypeScript Standard MIDI File (SMF Type 1) writer + lightweight IOI BPM estimator
 * for converting transcribed notes into Pianora-ready .mid files.
 */

import { DRUM_PROGRAM, MINIMUM_NOTE_DURATION_SEC, programForInstrument } from './mt3';

export interface TranscribedNote {
  instrument: string;
  pitch: number;
  start: number;
  end: number;
}

export interface MidiBuildOptions {
  /** Fixed BPM; if null/undefined, estimates tempo from note inter-onset intervals. */
  bpm?: number | null;
  /** Time signature numerator (e.g. 4 for 4/4, 3 for 3/4, 6 for 6/8). */
  timeSigNum?: number;
  /** Time signature denominator (4 or 8). */
  timeSigDen?: number;
  /** Keep only pitched notes in piano range (A0..C8) for clean Pianora import. */
  pianoOnly?: boolean;
}

const TICKS_PER_BEAT = 480;

/**
 * Lightweight tempo estimator using a Gaussian-smoothed inter-onset interval (IOI) histogram
 * across 55..175 BPM. Works cleanly on solo piano and pop audio without needing an extra model.
 */
export function estimateTempoBpm(notes: TranscribedNote[]): number {
  if (notes.length < 8) return 100;
  // Cluster simultaneous chord onsets within 35ms into single onset anchors
  const starts = notes.map((n) => n.start).sort((a, b) => a - b);
  const anchors: number[] = [];
  for (const s of starts) {
    if (anchors.length === 0 || s - anchors[anchors.length - 1] > 0.035) {
      anchors.push(s);
    }
  }
  if (anchors.length < 6) return 100;

  const minBpm = 55;
  const maxBpm = 175;
  const bins = new Float32Array(maxBpm - minBpm + 1);

  for (let i = 0; i < anchors.length; i++) {
    const t0 = anchors[i];
    for (let j = i + 1; j < Math.min(anchors.length, i + 10); j++) {
      const dt = anchors[j] - t0;
      if (dt < 0.15) continue;
      if (dt > 2.2) break;
      // Score direct beat + common subdivisions (2x eighth, 0.5x half)
      for (const mult of [1, 2, 0.5]) {
        const bpm = (60 / dt) * mult;
        if (bpm < minBpm || bpm > maxBpm) continue;
        const w = mult === 1 ? 1.0 : 0.45;
        // Prefer natural musical tempo center around ~95 BPM
        const prior = Math.exp(-0.5 * ((Math.log2(bpm / 96)) / 0.55) ** 2);
        const center = bpm - minBpm;
        const lo = Math.max(0, Math.floor(center) - 2);
        const hi = Math.min(bins.length - 1, Math.ceil(center) + 2);
        for (let b = lo; b <= hi; b++) {
          const d = b - center;
          bins[b] += w * prior * Math.exp(-0.5 * (d / 1.1) ** 2);
        }
      }
    }
  }

  let bestIdx = 45; // 100 BPM fallback
  let bestVal = -1;
  for (let i = 0; i < bins.length; i++) {
    if (bins[i] > bestVal) {
      bestVal = bins[i];
      bestIdx = i;
    }
  }
  return bestVal > 0 ? minBpm + bestIdx : 100;
}

function writeVarLen(out: number[], value: number): void {
  let v = Math.max(0, Math.round(value));
  const bytes = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.push((v & 0x7f) | 0x80);
    v >>= 7;
  }
  for (let i = bytes.length - 1; i >= 0; i--) out.push(bytes[i]);
}

function writeU16BE(out: number[], v: number): void {
  out.push((v >> 8) & 0xff, v & 0xff);
}

function writeU32BE(out: number[], v: number): void {
  out.push((v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
}

function pushAscii(out: number[], s: string): void {
  for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i) & 0x7f);
}

function buildTrackChunk(events: Array<{ tick: number; bytes: number[] }>): number[] {
  events.sort((a, b) => a.tick - b.tick);
  const body: number[] = [];
  let prevTick = 0;
  for (const ev of events) {
    const t = Math.max(prevTick, Math.round(ev.tick));
    writeVarLen(body, t - prevTick);
    for (const b of ev.bytes) body.push(b);
    prevTick = t;
  }
  writeVarLen(body, 0);
  body.push(0xff, 0x2f, 0x00);

  const chunk: number[] = [];
  pushAscii(chunk, 'MTrk');
  writeU32BE(chunk, body.length);
  for (const b of body) chunk.push(b);
  return chunk;
}

function foldToPianoRange(pitch: number): number {
  let p = Math.round(pitch);
  while (p < 21) p += 12;
  while (p > 108) p -= 12;
  return p;
}

/** Build a clean Standard MIDI File (Type 1) Uint8Array directly in the browser. */
export function buildMidiBytes(
  rawNotes: TranscribedNote[],
  opts: MidiBuildOptions = {},
): { bytes: Uint8Array<ArrayBuffer>; bpm: number; noteCount: number } {
  const bpm = Math.max(
    30,
    Math.min(300, Math.round(opts.bpm ?? estimateTempoBpm(rawNotes))),
  );
  const tsNum = opts.timeSigNum ?? 4;
  const tsDen = opts.timeSigDen ?? 4;
  const tsDenPow = tsDen === 8 ? 3 : tsDen === 2 ? 1 : 2;

  const filtered = rawNotes
    .filter((n) => {
      if (opts.pianoOnly && n.instrument === 'drums') return false;
      return n.pitch >= 0 && n.pitch <= 127;
    })
    .map((n) => ({
      instrument: opts.pianoOnly ? 'acoustic_piano' : n.instrument,
      isDrum: !opts.pianoOnly && n.instrument === 'drums',
      program: opts.pianoOnly ? 0 : n.instrument === 'drums' ? DRUM_PROGRAM : programForInstrument(n.instrument),
      pitch: opts.pianoOnly ? foldToPianoRange(n.pitch) : Math.round(n.pitch),
      start: Math.max(0, n.start),
      end: Math.max(Math.max(0, n.start) + MINIMUM_NOTE_DURATION_SEC, n.end),
    }));

  // Trim/merge overlapping same-instrument same-pitch notes (handles multi-instrument piano reduction cleanly)
  const byKey = new Map<string, typeof filtered>();
  for (const n of filtered) {
    const k = `${n.instrument}:${n.pitch}`;
    let arr = byKey.get(k);
    if (!arr) {
      arr = [];
      byKey.set(k, arr);
    }
    arr.push(n);
  }
  let clean: typeof filtered = [];
  for (const arr of byKey.values()) {
    arr.sort((a, b) => a.start - b.start);
    const merged: typeof filtered = [];
    for (const cur of arr) {
      const prev = merged[merged.length - 1];
      if (prev && opts.pianoOnly && cur.start - prev.start <= 0.035) {
        // Two instruments struck the exact same pitch nearly simultaneously -> merge into one piano key strike
        if (cur.end > prev.end) prev.end = cur.end;
        continue;
      }
      if (prev && prev.end > cur.start) prev.end = cur.start;
      merged.push(cur);
    }
    for (const n of merged) {
      if (n.end > n.start + 0.002) clean.push(n);
    }
  }
  clean.sort((a, b) => a.start - b.start || a.pitch - b.pitch);

  // For piano reduction, cap extreme simultaneous onset clusters (>10 notes within 30ms)
  // keeping top melody, lowest bass, and longest inner voices so sheet music stays readable.
  if (opts.pianoOnly && clean.length > 10) {
    const capped: typeof filtered = [];
    let i = 0;
    while (i < clean.length) {
      let j = i + 1;
      while (j < clean.length && clean[j].start - clean[i].start <= 0.03) j++;
      if (j - i <= 10) {
        for (let k = i; k < j; k++) capped.push(clean[k]);
      } else {
        const cluster = clean.slice(i, j).sort((a, b) => a.pitch - b.pitch);
        const bass = cluster[0];
        const melody = cluster[cluster.length - 1];
        const middle = cluster
          .slice(1, -1)
          .sort((a, b) => (b.end - b.start) - (a.end - a.start))
          .slice(0, 8);
        capped.push(bass, ...middle, melody);
      }
      i = j;
    }
    clean = capped.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  }

  const usPerBeat = Math.round(60_000_000 / bpm);
  const secToTick = (sec: number) => Math.max(0, Math.round((sec * bpm * TICKS_PER_BEAT) / 60));

  const metaEvents: Array<{ tick: number; bytes: number[] }> = [
    {
      tick: 0,
      bytes: [0xff, 0x51, 0x03, (usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff],
    },
    {
      tick: 0,
      bytes: [0xff, 0x58, 0x04, Math.max(1, Math.min(32, tsNum)), tsDenPow, 24, 8],
    },
  ];
  const tracks: number[][] = [buildTrackChunk(metaEvents)];

  const byInst = new Map<string, typeof clean>();
  for (const n of clean) {
    let arr = byInst.get(n.instrument);
    if (!arr) {
      arr = [];
      byInst.set(n.instrument, arr);
    }
    arr.push(n);
  }

  let nextChannel = 0;
  for (const [instName, instNotes] of byInst.entries()) {
    const isDrum = instName === 'drums';
    let channel: number;
    if (isDrum) {
      channel = 9;
    } else {
      if (nextChannel === 9) nextChannel = 10;
      channel = nextChannel % 16;
      nextChannel++;
    }
    const program = instNotes[0].program;
    const labelBytes = Array.from(instName.replace(/_/g, ' '), (c) => c.charCodeAt(0) & 0x7f);
    const evs: Array<{ tick: number; bytes: number[] }> = [
      { tick: 0, bytes: [0xff, 0x03, labelBytes.length, ...labelBytes] },
    ];
    if (!isDrum) {
      evs.push({ tick: 0, bytes: [0xc0 | channel, program & 0x7f] });
    }
    for (const n of instNotes) {
      const tOn = secToTick(n.start);
      const tOff = Math.max(tOn + 1, secToTick(n.end));
      evs.push({ tick: tOn, bytes: [0x90 | channel, n.pitch & 0x7f, 76] });
      evs.push({ tick: tOff, bytes: [0x80 | channel, n.pitch & 0x7f, 0] });
    }
    tracks.push(buildTrackChunk(evs));
  }

  const out: number[] = [];
  pushAscii(out, 'MThd');
  writeU32BE(out, 6);
  writeU16BE(out, 1);
  writeU16BE(out, tracks.length);
  writeU16BE(out, TICKS_PER_BEAT);
  for (const tr of tracks) {
    for (const b of tr) out.push(b);
  }
  const ab = new ArrayBuffer(out.length);
  const bytes = new Uint8Array(ab);
  bytes.set(out);
  return { bytes, bpm, noteCount: clean.length };
}
