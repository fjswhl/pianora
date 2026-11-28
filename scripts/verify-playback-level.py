"""Capture the studio's actual stereo output with a repeatable soft/medium/fortissimo MIDI."""
import argparse
import base64
import json
import math
import subprocess
from array import array
from pathlib import Path

import mido
from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument("--url", required=True)
parser.add_argument("--output", type=Path, required=True)
parser.add_argument("--midi", type=Path, help="capture the opening six seconds of an existing performance")
parser.add_argument("--baseline", type=Path, help="compare against a previous levels.json")
args = parser.parse_args()
args.output.mkdir(exist_ok=True, parents=True)
share = "abcd" * 8
if args.midi:
    mid_path = args.midi
else:
    mid = mido.MidiFile(ticks_per_beat=480)
    track = mid.add_track()
    # Identical phrases at two touch levels, followed by dense, hard-struck chords.
    for velocity, chord in [(45, [60, 64]), (75, [60, 64]), (127, [36, 48, 55, 60, 64, 67, 72, 76, 79, 84])]:
        for i in range(4):
            for pitch in chord:
                track.append(mido.Message("note_on", note=pitch, velocity=velocity))
            for j, pitch in enumerate(chord):
                track.append(mido.Message("note_off", note=pitch, time=480 if j == 0 else 0))
    mid_path = args.output / "touch.mid"
    mid.save(mid_path)

# Tap the same output node that feeds the speakers. Device volume is downstream.
capture = """
const connect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function(target, ...rest) {
  if (this.context instanceof AudioContext && target === this.context.destination) {
    if (!window.captureSink) window.captureSink = this.context.createMediaStreamDestination();
    connect.call(this, window.captureSink);
  }
  return connect.call(this, target, ...rest);
};
"""
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome")
    context = browser.new_context(service_workers="block", locale="zh-CN")
    context.add_init_script(capture)
    context.route("**/p/" + share + "/performance", lambda r: r.fulfill(
        path=mid_path, content_type="audio/midi", headers={"X-Pianora-Title": "Touch"}))
    context.route("**/p/" + share + "/notation", lambda r: r.fulfill(status=404))
    page = context.new_page()
    page.goto(args.url.rstrip("/") + "/#studio/" + share)
    page.wait_for_function("window.captureSink && document.querySelector('#playBtn:not(:disabled)')", timeout=120000)
    page.evaluate("""() => {
        const rec = new MediaRecorder(captureSink.stream, {mimeType:'audio/webm;codecs=pcm'});
        const chunks = [];
        rec.ondataavailable = e => chunks.push(e.data);
        window.recording = new Promise(resolve => {rec.onstop = async () => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(',')[1]);
            reader.readAsDataURL(new Blob(chunks));
        }});
        window.recorder = rec;
        rec.start();
    }""")
    page.locator("#playBtn").click()
    page.wait_for_function("Number(document.querySelector('#seekSlider').value) >= 5.9", timeout=20000)
    page.wait_for_timeout(500)
    page.evaluate("recorder.stop()")
    recording = args.output / "studio.webm"
    recording.write_bytes(base64.b64decode(page.evaluate("window.recording")))
    with page.expect_download() as dl:
        page.locator("#dlMidiBtn").click()
    assert Path(dl.value.path()).read_bytes() == mid_path.read_bytes()
    browser.close()

pcm = array("f")
pcm.frombytes(subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(recording),
    "-f", "f32le", "-ar", "44100", "-ac", "2", "pipe:1"]))
onset = next(i // 2 for i, sample in enumerate(pcm) if abs(sample) > 0.001)
def decibels(value):
    return round(20 * math.log10(value), 2)
levels = {"peak_dBFS": decibels(max(map(abs, pcm)))}
windows = ["opening", "middle", "ending"] if args.midi else ["soft", "medium", "loud"]
for index, name in enumerate(windows):
    start = 2 * (onset + round((2 * index + 0.1) * 44100))
    section = pcm[start:start + 2 * round(1.7 * 44100)]
    levels[name + "_rms_dBFS"] = decibels(math.sqrt(sum(x*x for x in section) / len(section)))
print(json.dumps(levels))
(args.output / "levels.json").write_text(json.dumps(levels, indent=2) + "\n")
if args.baseline:
    old = json.loads(args.baseline.read_text())
    assert levels["peak_dBFS"] <= -0.5, levels
    if args.midi:
        print({name: round(levels[name] - old[name], 2) for name in levels})
    else:
        for key in ["soft_rms_dBFS", "medium_rms_dBFS"]:
            assert levels[key] - old[key] >= 4, (key, old, levels)
        assert levels["soft_rms_dBFS"] + 4 < levels["medium_rms_dBFS"] < levels["loud_rms_dBFS"], levels
