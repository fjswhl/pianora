// Run verify-ornaments.py on each revision, then pass the two output directories here.
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  audioToWav, BasicMIDI, SoundBankLoader, SpessaSynthProcessor, SpessaSynthSequencer,
} from 'spessasynth_core';

const [baseline, current] = process.argv.slice(2);
if (!baseline || !current) throw new Error('Expected the baseline and current MIDI directories');
const rate = 44100;
const passages = [
  { id: 'goldberg', score: 'bach_goldberg_aria_BWV988', start: 0, end: 3.6, currentFirst: true },
  { id: 'invention', score: 'bach_invention_01_BWV772', start: 1.45, end: 3.12, currentFirst: false },
  { id: 'mozart', score: 'mozart_sonata_k545_1', start: 43.05, end: 45.85, currentFirst: true },
];
async function readBuffer(path) {
  const bytes = await readFile(path);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}
const piano = SoundBankLoader.fromArrayBuffer(await readBuffer('public/soundfonts/abbey_steinway_d.sf2'));

async function excerpt(path, start, end) {
  const synth = new SpessaSynthProcessor(rate, { eventsEnabled: false });
  synth.soundBankManager.addSoundBank(piano, 'piano');
  await synth.ready;
  const seq = new SpessaSynthSequencer(synth);
  seq.loadNewSongList([BasicMIDI.fromArrayBuffer(await readBuffer(path))]);
  seq.play();
  const frames = Math.round(end * rate);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  // Start from the beginning so the excerpt includes pedal state and ringing strings.
  for (let i = 0; i < frames; i += 128) {
    seq.processTick();
    synth.process(left, right, i, Math.min(128, frames - i));
  }
  return [left, right].map(channel => {
    const part = channel.subarray(Math.round(start * rate));
    const fade = Math.round(0.02 * rate);
    for (let i = 0; i < fade; i++) {
      part[i] *= i / fade;
      part[part.length - i - 1] *= i / fade;
    }
    return part;
  });
}

const key = {};
for (const { id, score, start, end, currentFirst } of passages) {
  const name = score + '.ly-原谱演奏.mid';
  const oldClip = await excerpt(join(baseline, name), start, end);
  const newClip = await excerpt(join(current, name), start, end);
  const [first, second] = currentFirst ? [newClip, oldClip] : [oldClip, newClip];
  const silence = Math.round(0.7 * rate);
  const pair = first.map((part, ch) => {
    const joined = new Float32Array(part.length + silence + second[ch].length);
    joined.set(part);
    joined.set(second[ch], part.length + silence);
    return joined;
  });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', 'pipe:0', '-b:a', '192k', join(current, id + '-ab.mp3')],
    { input: new Uint8Array(audioToWav(pair, rate)) });
  key[id] = { A: currentFirst ? '新版' : '旧版', B: currentFirst ? '旧版' : '新版', start, end };
}
await writeFile(join(current, 'listening-key.json'), JSON.stringify(key, null, 2) + '\n');
