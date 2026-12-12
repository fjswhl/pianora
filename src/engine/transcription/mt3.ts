/**
 * Pure-TypeScript port of MuScriptor's MT3 tokenizer, instrument groups,
 * and OpenNoteTracker streaming state machine.
 */

export const DRUM_PROGRAM = 128;
export const MINIMUM_NOTE_DURATION_SEC = 0.01;
export const MAX_SHIFT_STEPS = 1001;
export const FRAME_RATE = 100;

export const MT3_FULL_PLUS_GROUP_NAMES: Record<string, number> = {
  acoustic_piano: 0,
  electric_piano: 1,
  chromatic_percussion: 2,
  organ: 3,
  acoustic_guitar: 4,
  clean_electric_guitar: 5,
  distorted_electric_guitar: 6,
  acoustic_bass: 7,
  electric_bass: 8,
  violin: 9,
  viola: 10,
  cello: 11,
  contrabass: 12,
  orchestral_harp: 13,
  timpani: 14,
  string_ensemble: 15,
  synth_strings: 16,
  voice: 17,
  orchestra_hit: 18,
  trumpet: 19,
  trombone: 20,
  tuba: 21,
  french_horn: 22,
  brass_section: 23,
  soprano_and_alto_sax: 24,
  tenor_sax: 25,
  baritone_sax: 26,
  oboe: 27,
  english_horn: 28,
  bassoon: 29,
  clarinet: 30,
  flutes: 31,
  synth_lead: 32,
  synth_pad: 33,
  drums: 36,
};

export const GROUP_FIRST_PROGRAM: Record<number, number> = {
  0: 0, 1: 2, 2: 8, 3: 16, 4: 24, 5: 26, 6: 29, 7: 32, 8: 33,
  9: 40, 10: 41, 11: 42, 12: 43, 13: 46, 14: 47, 15: 48, 16: 50,
  17: 52, 18: 55, 19: 56, 20: 57, 21: 58, 22: 60, 23: 61, 24: 64,
  25: 66, 26: 67, 27: 68, 28: 69, 29: 70, 30: 71, 31: 72, 32: 80,
  33: 88, 34: 100, 35: 101,
};

const PROGRAM_TO_INSTRUMENT = new Map<number, string>();
const INSTRUMENT_TO_PROGRAM = new Map<string, number>();
for (const [name, gid] of Object.entries(MT3_FULL_PLUS_GROUP_NAMES)) {
  if (name === 'drums') continue;
  const prog = GROUP_FIRST_PROGRAM[gid];
  if (prog !== undefined) {
    PROGRAM_TO_INSTRUMENT.set(prog, name);
    INSTRUMENT_TO_PROGRAM.set(name, prog);
  }
}

export function instrumentForProgram(program: number): string {
  if (program === DRUM_PROGRAM) return 'drums';
  return PROGRAM_TO_INSTRUMENT.get(program) ?? `program_${program}`;
}

export function programForInstrument(instrument: string): number {
  if (instrument === 'drums') return DRUM_PROGRAM;
  const p = INSTRUMENT_TO_PROGRAM.get(instrument);
  if (p !== undefined) return p;
  if (instrument.startsWith('program_')) {
    return parseInt(instrument.slice('program_'.length), 10) || 0;
  }
  return 0;
}

export type EventType =
  | 'PAD'
  | 'EOS'
  | 'UNK'
  | 'shift'
  | 'pitch'
  | 'velocity'
  | 'tie'
  | 'program'
  | 'drum';

export interface VocabEvent {
  type: EventType;
  value: number;
}

export interface MT3Vocab {
  events: VocabEvent[];
  tokenIndex: Map<string, number>;
  eosId: number;
  tieId: number;
}

export function buildMT3Vocab(): MT3Vocab {
  const events: VocabEvent[] = [
    { type: 'PAD', value: 0 },
    { type: 'EOS', value: 0 },
    { type: 'UNK', value: 0 },
  ];
  for (let i = 0; i < MAX_SHIFT_STEPS; i++) events.push({ type: 'shift', value: i });
  for (let i = 0; i <= 127; i++) events.push({ type: 'pitch', value: i });
  for (let i = 0; i <= 1; i++) events.push({ type: 'velocity', value: i });
  events.push({ type: 'tie', value: 0 });
  for (let i = 0; i <= 129; i++) events.push({ type: 'program', value: i });
  for (let i = 0; i <= 127; i++) events.push({ type: 'drum', value: i });

  const tokenIndex = new Map<string, number>();
  events.forEach((ev, idx) => {
    tokenIndex.set(`${ev.type}:${ev.value}`, idx);
  });

  return {
    events,
    tokenIndex,
    eosId: 1,
    tieId: tokenIndex.get('tie:0')!,
  };
}

export function forbiddenTokenIds(vocab: MT3Vocab, instruments: string[]): Set<number> {
  if (instruments.length === 0) return new Set();
  const allowDrums = instruments.includes('drums');
  const allowedPrograms = new Set<number>();
  for (const name of instruments) {
    if (name === 'drums') continue;
    const gid = MT3_FULL_PLUS_GROUP_NAMES[name];
    if (gid !== undefined && GROUP_FIRST_PROGRAM[gid] !== undefined) {
      allowedPrograms.add(GROUP_FIRST_PROGRAM[gid]);
    }
  }
  const forbidden = new Set<number>();
  vocab.events.forEach((ev, idx) => {
    if (ev.type === 'program' && !allowedPrograms.has(ev.value)) {
      forbidden.add(idx);
    } else if (ev.type === 'drum' && !allowDrums) {
      forbidden.add(idx);
    }
  });
  return forbidden;
}

export function tieSectionTokenIds(
  vocab: MT3Vocab,
  openKeys: Array<[number, number]>,
): number[] {
  const tokens: number[] = [];
  let progState: number | null = null;
  const sorted = [...openKeys].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const [program, pitch] of sorted) {
    if (program !== progState) {
      const pid = vocab.tokenIndex.get(`program:${program}`);
      if (pid !== undefined) tokens.push(pid);
      progState = program;
    }
    const pitchId = vocab.tokenIndex.get(`pitch:${pitch}`);
    if (pitchId !== undefined) tokens.push(pitchId);
  }
  tokens.push(vocab.tieId);
  return tokens;
}

export interface ChunkBoundary {
  seekTime: number;
  nextSeekTime: number | null;
}

export type NoteAction =
  | { kind: 'start'; program: number; pitch: number; time: number }
  | { kind: 'end'; program: number; pitch: number; time: number }
  | { kind: 'drum'; pitch: number; time: number };

function keyStr(program: number, pitch: number): string {
  return `${program}:${pitch}`;
}

export class OpenNoteTracker {
  private vocab: VocabEvent[];
  private frameRate: number;
  private defaultProgram: number | null;
  private lastProgram: number | null = null;
  private open = new Map<string, { program: number; pitch: number; onset: number }>();
  private seekTime = 0;
  private nextSeekTime: number | null = null;
  private startTick = 0;
  private tickState = 0;
  private program: number | null = null;
  private velocity: number | null = null;
  private inPrologue = true;
  private tieSet = new Set<string>();
  private chunkStarted = false;

  constructor(vocab: MT3Vocab, frameRate = FRAME_RATE, defaultProgram: number | null = null) {
    this.vocab = vocab.events;
    this.frameRate = frameRate;
    this.defaultProgram = defaultProgram;
    this.lastProgram = defaultProgram;
  }

  /** Create an isolated snapshot for dry-run probing without mutating live tracker state. */
  clone(): OpenNoteTracker {
    const copy = Object.create(OpenNoteTracker.prototype) as OpenNoteTracker;
    copy.vocab = this.vocab;
    copy.frameRate = this.frameRate;
    copy.defaultProgram = this.defaultProgram;
    copy.lastProgram = this.lastProgram;
    copy.open = new Map(Array.from(this.open.entries(), ([k, v]) => [k, { ...v }]));
    copy.seekTime = this.seekTime;
    copy.nextSeekTime = this.nextSeekTime;
    copy.startTick = this.startTick;
    copy.tickState = this.tickState;
    copy.program = this.program;
    copy.velocity = this.velocity;
    copy.inPrologue = this.inPrologue;
    copy.tieSet = new Set(this.tieSet);
    copy.chunkStarted = this.chunkStarted;
    return copy;
  }

  feedBoundary(b: ChunkBoundary): NoteAction[] {
    let actions: NoteAction[] = [];
    if (this.chunkStarted && this.inPrologue) {
      actions = this.endAll(this.seekTime);
    }
    this.seekTime = b.seekTime;
    this.nextSeekTime = b.nextSeekTime;
    this.startTick = Math.round(b.seekTime * this.frameRate);
    this.tickState = this.startTick;
    this.program = this.defaultProgram ?? this.lastProgram;
    this.velocity = null;
    this.inPrologue = true;
    this.tieSet.clear();
    this.chunkStarted = true;
    return actions;
  }

  feedToken(tokenId: number): NoteAction[] {
    const event = this.vocab[tokenId];
    if (!event) return [];
    const etype = event.type;

    if (this.inPrologue) {
      if (etype === 'tie') {
        this.inPrologue = false;
        this.velocity = null;
        const ended: NoteAction[] = [];
        for (const [k, info] of Array.from(this.open.entries())) {
          if (!this.tieSet.has(k)) {
            this.open.delete(k);
            ended.push({
              kind: 'end',
              program: info.program,
              pitch: info.pitch,
              time: this.seekTime,
            });
          }
        }
        return ended;
      }
      if (etype === 'shift') {
        // Model skipped the tie token and jumped straight to timing events.
        // Recover gracefully instead of dropping the entire 5-second chunk!
        this.inPrologue = false;
        this.velocity = null;
        const ended = this.endAll(this.seekTime);
        if (event.value > 0) {
          this.tickState = this.startTick + event.value;
        }
        return ended;
      }
      if (etype === 'velocity') {
        // Model skipped tie + shift=0 and jumped straight to velocity.
        this.inPrologue = false;
        const ended = this.endAll(this.seekTime);
        this.velocity = event.value;
        return ended;
      }
      if (etype === 'program') {
        this.program = event.value;
        this.lastProgram = event.value;
      } else if (etype === 'pitch' && this.program !== null) {
        this.tieSet.add(keyStr(this.program, event.value));
      }
      return [];
    }

    if (etype === 'shift') {
      if (event.value > 0) {
        this.tickState = this.startTick + event.value;
      }
    } else if (etype === 'program') {
      this.program = event.value;
      this.lastProgram = event.value;
    } else if (etype === 'velocity') {
      this.velocity = event.value;
    } else if (etype === 'drum') {
      const time = this.tickState / this.frameRate;
      if (this.nextSeekTime === null || time < this.nextSeekTime) {
        return [{ kind: 'drum', pitch: event.value, time }];
      }
    } else if (etype === 'pitch') {
      const prog = this.program ?? this.defaultProgram ?? this.lastProgram;
      if (prog === null || this.velocity === null) return [];
      const time = this.tickState / this.frameRate;
      if (this.nextSeekTime !== null && time >= this.nextSeekTime) return [];
      const k = keyStr(prog, event.value);
      const actions: NoteAction[] = [];
      if (this.open.has(k)) {
        this.open.delete(k);
        actions.push({ kind: 'end', program: prog, pitch: event.value, time });
      }
      if (this.velocity > 0) {
        this.open.set(k, { program: prog, pitch: event.value, onset: time });
        actions.push({ kind: 'start', program: prog, pitch: event.value, time });
      }
      return actions;
    }
    return [];
  }

  finish(): NoteAction[] {
    if (this.chunkStarted && this.inPrologue) {
      return this.endAll(this.seekTime);
    }
    const actions: NoteAction[] = [];
    for (const info of this.open.values()) {
      actions.push({
        kind: 'end',
        program: info.program,
        pitch: info.pitch,
        time: info.onset + MINIMUM_NOTE_DURATION_SEC,
      });
    }
    this.open.clear();
    return actions;
  }

  openKeys(): Array<[number, number]> {
    const keys: Array<[number, number]> = [];
    for (const info of this.open.values()) {
      keys.push([info.program, info.pitch]);
    }
    keys.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return keys;
  }

  private endAll(time: number): NoteAction[] {
    const actions: NoteAction[] = [];
    for (const info of this.open.values()) {
      actions.push({ kind: 'end', program: info.program, pitch: info.pitch, time });
    }
    this.open.clear();
    return actions;
  }
}
