// Input: original-score MIDI files exported from the bundled LilyPond scores, named <catalog id>.mid.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import tone from '@tonejs/midi';
import {
  audioToWav,
  BasicMIDI,
  SoundBankLoader,
  SpessaSynthProcessor,
  SpessaSynthSequencer,
} from 'spessasynth_core';

const directory = process.argv[2];
if (!directory) throw Error('Pass the directory containing original-score MIDI exports');
const { Midi } = tone;
const studies = JSON.parse(readFileSync('catalog/studies.json'));
const buffer = (file) => Uint8Array.from(readFileSync(file)).buffer;
const piano = SoundBankLoader.fromArrayBuffer(buffer('public/soundfonts/abbey_steinway_d.sf2'));
for (const { score, first, last, comparison } of studies) {
  const midi = new Midi(buffer(join(directory, score + '.mid')));
  // These excerpts are from the opening section, before any meter changes or repeats.
  const [num, den] = midi.header.timeSignatures[0]?.timeSignature ?? [4, 4];
  const bar = (midi.header.ppq * num * 4) / den;
  const start = midi.header.ticksToSeconds((first - 1) * bar);
  const end = midi.header.ticksToSeconds(last * bar);
  const finalBeat = midi.header.ticksToSeconds(last * bar - (midi.header.ppq * 4) / den) - start;
  for (const take of comparison ? ['steady', 'lastbeat', 'rit'] : ['steady']) {
    const clip = new Midi();
    function time(t) {
      if (take === 'lastbeat') return t + Math.max(0, t - finalBeat) * 0.65;
      if (take === 'rit') return t + (0.38 * t * t) / (end - start);
      return t;
    }
    for (const original of midi.tracks) {
      const track = clip.addTrack();
      for (const n of original.notes) {
        if (n.time >= end || n.time + n.duration <= start) continue;
        const onset = time(Math.max(0, n.time - start));
        track.addNote({
          midi: n.midi,
          velocity: n.velocity,
          time: onset,
          duration: time(Math.min(end, n.time + n.duration) - start) - onset,
        });
      }
    }
    const rate = 32000;
    const synth = new SpessaSynthProcessor(rate, { eventsEnabled: false });
    synth.soundBankManager.addSoundBank(piano, 'grand');
    await synth.ready;
    const seq = new SpessaSynthSequencer(synth);
    seq.loadNewSongList([BasicMIDI.fromArrayBuffer(clip.toArray().buffer)]);
    seq.play();
    const length = Math.ceil((time(end - start) + 0.65) * rate);
    const channels = [new Float32Array(length), new Float32Array(length)];
    for (let i = 0; i < length; i += 128) {
      seq.processTick();
      synth.process(...channels, i, Math.min(128, length - i));
    }
    const file = `src/assets/studies/${score}-${first}-${last}-${take}.mp3`;
    writeFileSync(
      file,
      execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'mp3', '-b:a', '80k', 'pipe:1'], {
        input: new Uint8Array(audioToWav(channels, rate)),
        maxBuffer: 8_000_000,
      }),
    );
  }
}
