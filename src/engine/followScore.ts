import { scoreToPerformanceTime } from './performanceClock';
import type { Midi } from '@tonejs/midi';
import type { SimpleNote } from './arpeggio';

interface Measure {
  moment: number; // LilyPond time in whole notes
  end: number;
  number: number;
  left: number;
  right: number;
  row: number;
  anchors?: { moment: number; x: number; rest?: boolean }[];
}

interface System {
  page: number;
  moment: number;
  end: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface FollowScore {
  rows: System[];
  measures: Measure[];
  repeats: string;
  pages: { box: number[] }[];
}

function translation(element: Element) {
  const match = /translate\(([-+.\deE]+)[,\s]+([-+.\deE]+)\)/.exec(element.getAttribute('transform') ?? '');
  return match && [Number(match[1]), Number(match[2])];
}

const engravedScores = new WeakMap<string[], FollowScore>();

export function registerFollowScore(sources: string[], score: FollowScore): void {
  engravedScores.set(sources, score);
}

export function readFollowScore(sources: string[]): FollowScore {
  const cached = engravedScores.get(sources);
  if (cached) return cached;
  const rows: System[] = [];
  const measures: Measure[] = [];
  let repeats = '';
  let number = 1;
  const pages = sources.map((source, page) => {
    const svg = new DOMParser().parseFromString(source, 'image/svg+xml');
    const box = (svg.documentElement.getAttribute('viewBox') ?? '').split(/\s+/).map(Number);
    const systems = new Map<number, System>();
    for (const staff of svg.querySelectorAll('[data-system]')) {
      repeats ||= staff.getAttribute('data-repeats') ?? '';
      const moment = Number(staff.getAttribute('data-system'));
      if (systems.has(moment)) continue;
      const lines = [...staff.querySelectorAll('line')];
      if (!lines.length) continue;
      const first = lines[0];
      const start = translation(first.parentElement!);
      const last = translation(lines[lines.length - 1].parentElement!);
      if (!start || !last) continue;
      const center = (start[1] + last[1]) / 2;
      systems.set(moment, {
        page, moment, end: Number(staff.getAttribute('data-end')),
        left: start[0], right: start[0] + Number(first.getAttribute('x2')),
        top: center + Number(staff.getAttribute('data-top')),
        bottom: center + Number(staff.getAttribute('data-bottom')),
      });
    }
    const boundaries = new Map<number, Map<number, { x: number; number: number }>>();
    for (const bar of svg.querySelectorAll('[data-line][data-moment]')) {
      const row = Number(bar.getAttribute('data-line'));
      const moment = Number(bar.getAttribute('data-moment'));
      const mark = bar.querySelector('[transform]');
      const position = mark && translation(mark);
      if (!position) continue;
      if (!boundaries.has(row)) boundaries.set(row, new Map());
      boundaries.get(row)!.set(moment, {
        x: position[0], number: Number(bar.getAttribute('data-number')),
      });
    }
    const onsets = new Map<number, number>();
    for (const head of svg.querySelectorAll('[data-onset]')) {
      const onset = Number(head.getAttribute('data-onset'));
      if (onsets.has(onset)) continue;
      const mark = head.querySelector('[transform]');
      const pos = mark && translation(mark);
      if (pos) onsets.set(onset, pos[0]);
    }
    const pageStart = measures.length;
    for (const system of [...systems.values()].sort((a, b) => a.moment - b.moment)) {
      const row = rows.length;
      rows.push(system);
      let left = system.left;
      let moment = system.moment;
      const bars = boundaries.get(moment) ?? [];
      for (const [end, mark] of [...bars].sort(([a], [b]) => a - b)) {
        if (end > moment && mark.x > left) {
          measures.push({ row, left, right: mark.x, moment, end, number });
          moment = end;
          left = mark.x;
        }
        number = mark.number;
      }
      if (system.end > moment && system.right > left)
        measures.push({ row, left, right: system.right, moment, end: system.end, number });
    }
    const points = [...onsets].sort(([a],[b]) => a-b);
    let i = 0;
    for (const bar of measures.slice(pageStart)) {
      bar.anchors = [];
      while (i < points.length && points[i][0] < bar.end) {
        const [moment, x] = points[i++];
        if (moment >= bar.moment) bar.anchors.push({ moment, x });
      }
    }
    return { box };
  });
  const score = { rows, measures, pages, repeats };
  engravedScores.set(sources, score);
  return score;
}

// LilyPond emits repeat and alternative events even when the MIDI score has
// been unfolded separately from the printed score (e.g. Mozart K.331).
export function performanceOrder({ measures, repeats }: FollowScore, midi: Midi) {
  const writtenEnd = measures.at(-1)?.end ?? 0;
  if (!repeats) return measures;
  const endTick = midi.tracks.reduce((end, track) => Math.max(end, track.endOfTrackTicks ?? 0), midi.durationTicks);
  if (endTick <= writtenEnd * midi.header.ppq * 4 + 1) return measures;
  const events = repeats.split(';').map(value => {
    const [moment, kind, numbers] = value.split(':');
    return { moment: Number(moment), kind, numbers: numbers ? numbers.split(',').map(Number) : [] };
  });
  type Section = { passes: number[]; bars: Measure[] };
  const stack: { count: number; sections: Section[] }[] = [];
  const order: Measure[] = [];
  const current = () => stack.at(-1)?.sections.at(-1)?.bars ?? order;
  // Bound expansion for imported and shared scores with malformed repeat metadata.
  let work = 0;
  const budget = Math.max(100_000, measures.length * 16);
  let next = 0;
  for (let i = 0; i <= measures.length; i++) {
    const bar = measures[i];
    while (next < events.length && events[next].moment <= (bar?.moment ?? Infinity)) {
      const { kind, numbers } = events[next++];
      const frame = stack.at(-1);
      if (kind === 'start') {
        if (!Number.isSafeInteger(numbers[0]) || numbers[0] < 1 || numbers[0] > budget) return measures;
        stack.push({ count: numbers[0], sections: [{ passes: [], bars: [] }] });
      } else if (frame && kind === 'ending' && numbers.length) {
        frame.sections.push({ passes: numbers, bars: [] });
      } else if (frame && (kind === 'ending' || frame.sections.length === 1)) {
        stack.pop();
        const target = current();
        for (let pass = 1; pass <= frame.count; pass++) {
          for (const section of frame.sections) {
            work += 1 + section.bars.length;
            if (work > budget) return measures;
            if (!section.passes.length || section.passes.includes(pass))
              for (const measure of section.bars) target.push(measure);
          }
        }
      }
    }
    if (bar) current().push(bar);
  }
  return stack.length || !order.length ? measures : order;
}

export function followTimeline(score: FollowScore, midi: Midi, notes: (Pick<SimpleNote, 'scoreTime' | 's'> & Partial<Pick<SimpleNote, 'd'>>)[], duration: number, withNotes = true) {
  const playbackTime = scoreToPerformanceTime(notes);
  const ticksPerWhole = midi.header.ppq * 4;
  const noteEnds = new Map<number, number>();
  const performed = new Map<number, { first: number; last: number }>();
  if (withNotes) {
    for (const n of notes) {
      if (n.scoreTime === undefined || n.d === undefined) continue;
      const tick = midi.header.secondsToTicks(n.scoreTime);
      const sameAttack = performed.get(tick);
      performed.set(tick, { first: Math.min(n.s, sameAttack?.first ?? Infinity), last: Math.max(n.s+n.d, sameAttack?.last ?? 0) });
    }
    for (const track of midi.tracks) for (const note of track.notes) {
      noteEnds.set(note.ticks, Math.max(noteEnds.get(note.ticks) ?? 0, note.ticks + note.durationTicks));
    }
  }
  let ticks = 0;
  let previous = 0;
  const timeAt = (tick: number) => playbackTime(midi.header.ticksToSeconds(Math.round(tick)));
  let pass = 0;
  const bars = performanceOrder(score, midi).map((bar, i, order) => {
    if (i > 0 && bar.moment <= order[i-1].moment) pass++;
    const scoreStart = midi.header.ticksToSeconds(Math.round(ticks));
    const start = Math.max(previous, playbackTime(scoreStart));
    let lastAttack = start;
    const points = withNotes ? bar.anchors ?? [] : [];
    const cues = points.map((point, i) => {
      const tick = Math.round(ticks + (point.moment - bar.moment) * ticksPerWhole);
      const attack = performed.get(tick);
      const onset = Math.max(lastAttack, attack?.first ?? timeAt(tick));
      lastAttack = onset;
      const nextMoment = points[i + 1]?.moment ?? bar.end;
      const nextTick = ticks + (nextMoment - bar.moment) * ticksPerWhole;
      const release = point.rest ? onset : attack?.last ?? timeAt(Math.min(noteEnds.get(tick) ?? nextTick, nextTick));
      // Isolate the printed note column; chord seconds can overhang the main stem.
      const left = Math.max(bar.left, (points[i - 1] ? (point.x + points[i - 1].x) / 2 : bar.left), point.x - 2);
      const right = Math.min(bar.right, (points[i + 1] ? (point.x + points[i + 1].x) / 2 : bar.right), point.x + 2.8);
      return { start: onset, end: Math.max(onset, release), left, right, x: point.x, moment: point.moment };
    });
    ticks += (bar.end - bar.moment) * ticksPerWhole;
    previous = start;
    const scoreEnd = midi.header.ticksToSeconds(Math.round(ticks));
    return { bar, scoreStart, scoreEnd, start, cues, pass, nextRowIndex: -1, end: duration };
  });
  // Preview the next system in performance order, including jumps to repeat signs and alternate endings.
  for (let i = bars.length - 1; i >= 0; i--) {
    const next = bars[i + 1];
    bars[i].end = next?.start ?? Math.max(bars[i].start, duration);
    if (next) bars[i].nextRowIndex = next.bar.row !== bars[i].bar.row ? i+1 : next.nextRowIndex;
  }
  return bars;
}
