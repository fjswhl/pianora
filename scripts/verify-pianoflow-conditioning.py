"""Verify score conditioning in Chrome with the built app, Playwright and mido."""
import json
import os
from pathlib import Path
from statistics import mean

import mido
from playwright.sync_api import expect, sync_playwright

from control_actions import choose_option

out = Path(os.getenv("PIANORA_ARTIFACTS", "artifacts/pianoflow-conditioning"))
out.mkdir(parents=True, exist_ok=True)


def lily(dynamic, tempo):
    return rf"""\version "2.24.3"
\score {{ \new Staff {{ \time 4/4 \tempo 4=110
 c'4\p d' e' f' | \tempo 4={tempo} c'4\{dynamic} d' e' f' |
 c'4 d' e' f' | }} \layout {{}} \midi {{}} }}
"""


def export(page, track, path):
    page.get_by_role("button", name=track, exact=True).click()
    with page.expect_download() as download:
        page.locator("#dlMidiBtn").click()
    download.value.save_as(path)
    time = 0
    notes = []
    for event in mido.MidiFile(path):
        time += event.time
        if event.type == "note_on" and event.velocity:
            notes.append((round(time, 5), event.note, event.velocity))
    assert len(notes) == 12
    return notes


with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome")
    ctx = browser.new_context(accept_downloads=True, locale="zh-CN")
    if os.getenv("PIANORA_FORCE_WASM"):
        ctx.add_init_script("Reflect.deleteProperty(Navigator.prototype, 'gpu')")
    report = {}
    for name, dynamic, tempo in [("pp", "pp", 110), ("ff", "ff", 110), ("ff-slow", "ff", 70)]:
        page = ctx.new_page()
        page.goto(os.getenv("PIANORA_URL", "http://127.0.0.1:4275") + "/#editor")
        source = lily(dynamic, tempo)
        (out / f"{name}.ly").write_text(source)
        page.locator("#fileInput").set_input_files(out / f"{name}.ly")
        expect(page.locator("#lyEditor")).to_have_value(source)
        choose_option(page.locator("#performanceModel"), "pianoflow")
        page.locator(".advanced summary").click()
        page.locator("#seed").fill("42")
        choose_option(page.locator("#batchCount"), "1")
        page.locator("#renderBtn").click()
        page.wait_for_url("**/#studio", timeout=240000)
        report[name] = {
            "score": export(page, "原谱演奏", out / f"{name}-score.mid"),
            "final": export(page, "琶音还原版", out / f"{name}-final.mid"),
        }
        page.close()
    (out / "result.json").write_text(json.dumps(report, indent=2))
    pp, ff, slow = (report[name]["final"] for name in ("pp", "ff", "ff-slow"))
    assert mean(n[2] for n in ff[4:]) > mean(n[2] for n in pp[4:]), report
    assert slow[-1][0] - slow[4][0] > ff[-1][0] - ff[4][0], report
    # The existing timing calibration adjusts onsets only. Different output
    # velocities prove the model itself received the changed tempo condition.
    assert [n[2] for n in slow] != [n[2] for n in ff], report
    browser.close()
