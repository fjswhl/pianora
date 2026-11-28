import type { Midi } from '@tonejs/midi';
import type { Note } from '@tonejs/midi/dist/Note';
import type { SimpleNote } from './arpeggio';

const kinds = ['trill', 'prall', 'mordent', 'prallmordent', 'turn', 'reverseturn'] as const;
type Kind = (typeof kinds)[number];
export interface Ornament {
  kind: Kind;
  upper: number;
  lower: number;
  start?: 'upper' | 'below' | 'main';
  accelerate?: boolean;
  second?: number;
  last?: number;
  long?: boolean;
  approach?: number;
  departure?: number;
  beats?: number;
  ending?: boolean;
}

// Indices follow the (onset, pitch) order used by every model. Store only
// decorated notes and their melodic neighbours; the written MIDI stays intact.
export interface ScoreOrnament extends Ornament {
  index: number;
  pitch: number;
  previous?: number;
  next?: number;
  writtenGap: number;
  quarterSeconds: number;
  writtenDuration: number;
  baroque: boolean;
}

interface Neighbours {
  previous?: Note;
  next?: Note;
}

export function collectOrnaments(
  midi: Midi,
  marks: Map<Note, Ornament>,
  composer: string,
  voiceOf: (note: Note) => string = () => '',
  links?: Map<Note, Neighbours>
): ScoreOrnament[] {
  if (!marks.size) return [];
  const ordered = midi.tracks
    .flatMap((track) => track.notes)
    .sort((a, b) => a.ticks - b.ticks || a.midi - b.midi);
  const index = new Map(ordered.map((n, i) => [n, i]));
  const plan: ScoreOrnament[] = [];
  for (const track of midi.tracks) {
    const voices = new Map<string, Note[]>();
    for (const n of track.notes) {
      const voice = voiceOf(n);
      if (!voices.has(voice)) voices.set(voice, []);
      voices.get(voice)!.push(n);
    }
    for (const voice of voices.values())
      for (const [i, n] of voice.entries()) {
        const mark = marks.get(n);
        if (!mark) continue;
        let left = i - 1,
          right = i + 1;
        while (left >= 0 && voice[left].ticks === n.ticks) left--;
        while (right < voice.length && voice[right].ticks === n.ticks) right++;
        const adjacent = links?.get(n) ?? { previous: voice[left], next: voice[right] };
        plan.push({
          ...mark,
          index: index.get(n)!,
          pitch: n.midi,
          previous: adjacent.previous && index.get(adjacent.previous),
          next: adjacent.next && index.get(adjacent.next),
          writtenGap: adjacent.next ? adjacent.next.time - n.time : n.duration,
          writtenDuration: n.duration,
          quarterSeconds: midi.header.ticksToSeconds(n.ticks + midi.header.ppq) - n.time,
          baroque: /johann sebastian bach|j\.?\s*s\.?\s*bach|bwv\s*\d/i.test(composer),
        });
      }
  }
  return plan;
}

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

function pitchesFor(mark: ScoreOrnament, span: number, interval: number, previous?: SimpleNote) {
  const { pitch: p, upper, lower, kind } = mark;
  const start = mark.start ?? (kind === 'trill' && mark.baroque && previous?.p !== upper ? 'upper' : 'main');
  const first = start === 'upper' ? upper : start === 'below' ? lower : p;
  let pitches: number[];
  if (kind === 'turn' || kind === 'reverseturn') {
    const opening = kind === 'turn' ? upper : lower;
    const resolution = kind === 'turn' ? lower : upper;
    // Written counts include the initial attack. Keep the turn's resolving pair.
    const count = clamp(Math.round(mark.beats ?? (mark.start === 'main' ? 5 : 4)), 2, 2048);
    pitches = Array.from({ length: count - 2 }, (_, i) =>
      (i % 2 === 0) === (mark.start !== 'main') ? opening : p
    );
    pitches.push(resolution, p);
    if (mark.start) pitches[0] = first;
  } else if (kind === 'prallmordent') {
    // Trillo und mordant: retain the upper preparation and lower resolution.
    const pairs = clamp(Math.round(span / (3.8 * interval)), 1, 4);
    pitches = Array.from({ length: pairs * 2 }, (_, i) => (i % 2 ? p : upper));
    pitches.push(lower, p);
  } else {
    const neighbour = kind === 'mordent' ? lower : upper;
    const defaultCount = kind === 'trill' ? Math.max(3, span / interval) : mark.long ? 5 : 3;
    const count = clamp(Math.round(mark.beats ?? defaultCount), 2, 2048);
    const pair = first === p ? [p, neighbour] : [neighbour, p];
    pitches = Array.from({ length: count }, (_, i) => pair[i % 2]);
    pitches[0] = first;
  }
  if (mark.approach !== undefined && mark.approach !== pitches[0]) pitches.unshift(mark.approach);
  if (mark.departure !== undefined) pitches.push(mark.departure, p);
  else if (mark.ending) pitches.push(lower, p);
  return pitches;
}

function performMark(
  n: SimpleNote,
  mark: ScoreOrnament,
  previous: SimpleNote | undefined,
  next: SimpleNote | undefined,
  character: number
): SimpleNote[] {
  const gap = next ? next.s - n.s : n.d;
  // A pedal tail or legato overlap is not extra time in which to insert attacks.
  const stretch = next && mark.writtenGap > 0 ? clamp(gap / mark.writtenGap, 0.4, 2.5) : 1;
  const writtenSpan = Math.min(gap, mark.writtenDuration * stretch);
  // A long trill carries the phrase into its written resolution, even when a
  // model predicts a short key release for the single unornamented host.
  const measured = mark.second !== undefined || mark.last !== undefined;
  const carry = measured || (mark.kind === 'trill' && mark.writtenDuration >= mark.quarterSeconds);
  const span = carry && next ? writtenSpan : Math.min(n.d, writtenSpan);
  if (span < 0.018 || n.p !== mark.pitch) return [n];
  const beat = mark.quarterSeconds * stretch;
  const interval = clamp(0.054 + 0.039 * beat + 0.012 * character, 0.048, 0.14);
  const pitches = pitchesFor(mark, span, interval, previous);
  if (pitches.some((p) => !Number.isInteger(p) || p < 0 || p > 127) || span / pitches.length < 0.002)
    return [n];

  const last = pitches.length - 1;
  const prepared = mark.kind === 'prallmordent' || pitches[0] === mark.upper;
  const full = mark.kind === 'trill';
  // Short waves brush past the principal, whereas a trill occupies its host.
  const defaultLanding = full
    ? last / (last + 1)
    : Math.min(prepared ? 0.78 : 0.54, ((last * interval) / span) * (prepared ? 1.12 : 0.78));
  // When only the second attack is written, fit the unwritten attacks after it.
  const inferredLanding =
    mark.second === undefined ? defaultLanding : mark.second + (1 - mark.second) * (last - 1) / last;
  const landing = clamp(mark.last ?? inferredLanding, 0.002, 0.999);
  const risingIntoMark = previous && previous.p < n.p;
  const leadWeight = prepared ? 1.7 + 0.55 * character + (risingIntoMark ? 0.7 : 0) : 1.15;
  const accelerate = mark.accelerate ?? (full && last > 4);
  const firstWeight = accelerate ? Math.max(1.65, leadWeight) : leadWeight;
  const second =
    last === 1
      ? landing
      : clamp(mark.second ?? (landing * firstWeight) / (firstWeight + last - 1), 0.001, landing - 0.001);
  const onsets = [0, second];
  if (last > 1) {
    const weights = Array.from({ length: last - 1 }, (_, i) =>
      accelerate ? 1.5 - (0.85 * i) / Math.max(1, last - 2) : 1
    );
    const total = weights.reduce((a, b) => a + b, 0);
    for (const weight of weights) onsets.push(onsets.at(-1)! + ((landing - second) * weight) / total);
  }
  const direction = clamp(((next?.v ?? n.v) - n.v) / 24, -1, 1);
  const melodicLift = next && next.p > n.p ? 0.035 : 0;
  return pitches.map((p, i) => {
    const fraction = onsets[i];
    const offset = fraction * span;
    const emphasis = i === 0 ? (prepared ? 1.02 : 1) : i === last ? 0.99 : 0.82 + 0.07 * (p === n.p ? 1 : 0);
    return {
      p,
      s: n.s + offset,
      scoreTime: n.scoreTime ?? n.s,
      d: i === last ? span - offset : (onsets[i + 1] - fraction) * span,
      v: clamp(Math.round(n.v * (emphasis + (0.07 * direction + melodicLift) * fraction)), 1, 127),
    };
  });
}

// Principal notes may already have been reordered by arpeggio restoration.
export function playOrnaments(notes: SimpleNote[], plan: ScoreOrnament[], seed = 0): SimpleNote[] {
  if (!plan.length) return notes;
  const byIndex = new Map(notes.map((n, i) => [n.scoreIndex ?? i, n]));
  const expanded = new Map<SimpleNote, SimpleNote[]>();
  // One repeatable phrasing choice per take, shared across the passage.
  const character = ((Math.imul(seed, 2654435761) >>> 0) / 0xffffffff) * 2 - 1;
  for (const mark of plan) {
    const n = byIndex.get(mark.index);
    if (n)
      expanded.set(
        n,
        performMark(n, mark, byIndex.get(mark.previous ?? -1), byIndex.get(mark.next ?? -1), character)
      );
  }
  return notes.flatMap((n) => expanded.get(n) ?? [n]).sort((a, b) => a.s - b.s || a.p - b.p);
}

export function readLilyOrnaments(midi: Midi, sidecar: string, composer: string): ScoreOrnament[] {
  if (!sidecar.trim()) return [];
  const at = new Map<string, Note | null>();
  for (const track of midi.tracks)
    for (const note of track.notes) {
      const id = note.ticks + '/' + note.midi;
      at.set(id, at.has(id) ? null : note);
    }
  function lookup(moment: string, pitch: string) {
    const tick = Math.round(Number(moment) * 4 * midi.header.ppq);
    for (const offset of [0, -1, 1]) {
      const key = tick + offset + '/' + pitch;
      if (at.has(key)) return at.get(key) ?? undefined;
    }
  }
  const marks = new Map<Note, Ornament>();
  const links = new Map<Note, Neighbours>();
  for (const line of sidecar.trim().split('\n')) {
    const [moment, pitch, name, upper, lower, prevTime, prevPitch, nextTime, nextPitch] = line.split('\t');
    const kind = kinds.find((k) => k === name);
    const n = lookup(moment, pitch);
    if (!kind || !n) continue;
    marks.set(n, { kind, upper: Number(upper), lower: Number(lower) });
    links.set(n, { previous: lookup(prevTime, prevPitch), next: lookup(nextTime, nextPitch) });
  }
  return collectOrnaments(midi, marks, composer, undefined, links);
}

const xmlKinds: Record<string, Kind> = {
  'trill-mark': 'trill',
  'inverted-mordent': 'prall',
  mordent: 'mordent',
  turn: 'turn',
  'inverted-turn': 'reverseturn',
};
const steps = 'CDEFGAB';
const semitones = [0, 2, 4, 5, 7, 9, 11];
const accidentals: Record<string, number> = {
  sharp: 1,
  flat: -1,
  natural: 0,
  'double-sharp': 2,
  'flat-flat': -2,
};

export function readXmlOrnament(
  note: Element,
  step: string,
  octave: number,
  pitch: number,
  fifths: number,
  continuedTrill: boolean,
  measureAccidental: (step: string, octave: number) => number | undefined
): Ornament | undefined {
  const ornaments = note.querySelector('notations > ornaments');
  const symbol = Array.from(ornaments?.children ?? []).find((el) => Object.hasOwn(xmlKinds, el.tagName));
  const kind = symbol ? xmlKinds[symbol.tagName] : continuedTrill ? 'trill' : undefined;
  const line = ornaments?.querySelector('wavy-line');
  const attribute = (name: string) => symbol?.getAttribute(name) ?? line?.getAttribute(name);
  const ending = attribute('two-note-turn');
  if (!kind) return;
  const neighbor = (dir: number) => {
    const index = steps.indexOf(step) + dir;
    const i = (index + 7) % 7;
    const oct = octave + Math.floor(index / 7);
    const letter = steps[i];
    const keyAlter =
      fifths > 0
        ? Number('FCGDAEB'.slice(0, fifths).includes(letter))
        : -Number('BEADGCF'.slice(0, -fifths).includes(letter));
    const signs = Array.from(ornaments?.querySelectorAll('accidental-mark') ?? []);
    // On a single-neighbor ornament the sign modifies that neighbor, even
    // when the engraver printed the entire ornament above the staff.
    const accidental =
      signs.length === 1 && (kind === 'mordent' || kind === 'prall')
        ? dir === (kind === 'mordent' ? -1 : 1)
          ? signs[0]
          : undefined
        : signs.find((el) => (el.getAttribute('placement') === 'below') === dir < 0);
    const explicit = accidentals[accidental?.textContent?.trim() ?? ''];
    const alternatingSide = kind === 'mordent' ? -1 : 1;
    const interval = dir === alternatingSide ? attribute('trill-step') : ending;
    if (explicit == null && interval === 'unison') return pitch;
    if (explicit == null && (interval === 'half' || interval === 'whole'))
      return pitch + dir * (interval === 'half' ? 1 : 2);
    return (oct + 1) * 12 + semitones[i] + (explicit ?? measureAccidental(letter, oct) ?? keyAlter);
  };
  const start = attribute('start-note');
  const beats = Number(attribute('beats'));
  function percentage(name: string) {
    const text = attribute(name);
    const value = Number(text);
    return text && Number.isFinite(value) && value >= 0 && value <= 100 ? value / 100 : undefined;
  }
  const upper = neighbor(1),
    lower = neighbor(-1);
  const auxiliary = (side?: string | null) =>
    side === 'above' ? upper : side === 'below' ? lower : undefined;
  return {
    kind,
    upper,
    lower,
    ending: ending === 'half' || ending === 'whole',
    start: start === 'upper' || start === 'below' || start === 'main' ? start : undefined,
    beats: Number.isFinite(beats) && beats > 0 ? beats : undefined,
    accelerate: attribute('accelerate') == null ? undefined : attribute('accelerate') === 'yes',
    second: percentage('second-beat'),
    last: percentage('last-beat'),
    long: attribute('long') === 'yes',
    approach: auxiliary(attribute('approach')),
    departure: auxiliary(attribute('departure')),
  };
}
