"""Verify native follow-score rendering through the studio. Run against a local build
with the audio/model assets installed. PIANORA_URL, PIANORA_BROWSER and
PIANORA_ARTIFACTS work as in verify-studio.py.
"""
import json
import os
import subprocess
from tempfile import TemporaryDirectory
from pathlib import Path
from control_actions import choose_option
from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
artifacts = Path(os.getenv("PIANORA_ARTIFACTS", root / "artifacts"))
artifacts.mkdir(parents=True, exist_ok=True)
with sync_playwright() as p:
    browser = p.chromium.launch(channel=os.getenv("PIANORA_BROWSER", "chrome"))
    page = browser.new_page(viewport={"width": 1440, "height": 1000}, has_touch=True)
    page.goto(os.getenv("PIANORA_URL", "http://127.0.0.1:4173") + "/#editor")
    choose_option(page.locator("#presetSelect"), "mozart_sonata_k331_tema")
    page.locator("summary").first.click()
    page.locator("#cfmSteps").fill("4")
    choose_option(page.locator("#batchCount"), "2")
    page.locator("#renderBtn").click()
    page.wait_for_function("location.hash === '#studio' || document.querySelector('#errBox')", timeout=240000)
    assert page.url.endswith("#studio"), page.locator("#errBox").inner_text()
    systems = page.locator(".follow-system")
    mark = page.locator(".follow-highlight")
    note = page.locator(".follow-note")
    seek = page.locator("#seekSlider")

    def seek_to(seconds):
        seek.fill(format(round(seconds, 1), "g"))

    def check_score_above_piano():
        player = page.locator(".roll-card")
        score = player.get_by_role("group", name="随奏谱")
        expect(score).to_be_visible()
        staff = score.bounding_box()
        keys = player.locator("#pianoCanvas").bounding_box()
        assert 0 <= keys["y"] - (staff["y"] + staff["height"]) <= 20

    expect(systems).to_have_count(2, timeout=120000)
    expect(mark).to_have_attribute("data-bar", "1")
    expect(page.locator("#pianoCanvas")).to_be_visible()
    expect(page.locator(".mixer-field small")).to_contain_text("就绪", timeout=120000)
    page.get_by_role("button", name="原谱演奏", exact=True).click()

    # The score has 8 + 10 written bars, each section played twice at eighth=112.
    bar_seconds = 6 * 60 / 112
    for played, printed in [(9, 1), (17, 9), (27, 9), (36, 18), (3, 3)]:
        seek_to((played - 1 + 0.2) * bar_seconds)
        expect(mark).to_have_attribute("data-bar", str(printed))
        expect(systems.first).to_have_attribute("data-current", "true")
        if played == 36:
            expect(systems.last).to_have_attribute("data-row", "4")
    seek_to(bar_seconds * 3 - 0.28)
    page.locator("#playBtn").click()
    expect(mark).to_have_attribute("data-bar", "4")
    expect(note).to_be_visible()
    onset = note.get_attribute("data-onset")
    page.wait_for_function("m => {const n=document.querySelector('.follow-note'); return n && n.dataset.onset !== m}", arg=onset)
    page.locator("#playBtn").click()
    expect(page.locator("#playBtn")).to_have_text("播放")
    page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
    paused = note.get_attribute("data-onset")
    page.wait_for_timeout(300)
    assert note.get_attribute("data-onset") == paused
    page.locator("#stopBtn").click()
    expect(mark).to_have_attribute("data-bar", "1")
    for track in ["AI 演绎", "琶音还原版"]:
        page.get_by_role("button", name=track, exact=True).click()
        page.locator("#takesBar .take-card").nth(1).click()
        seek.press("End")
        expect(mark).to_have_attribute("data-bar", "18")
        expect(systems).to_have_count(1)
    page.get_by_role("button", name="原谱演奏", exact=True).click()
    seek_to(bar_seconds * 18.4)
    expect(mark).to_have_attribute("data-bar", "11")
    check_score_above_piano()
    page.locator(".roll-card").screenshot(path=artifacts / "follow-score.png")
    follow = page.locator(".follow-score")
    follow.screenshot(path=artifacts / "current-and-next.png")
    if os.getenv("PIANORA_CAPTURE_ANIMATION"):
        with TemporaryDirectory() as frames:
            seek_to(bar_seconds * 12 - 1.5)
            page.locator("#playBtn").click()
            for frame in range(36):
                follow.screenshot(path=Path(frames) / f"{frame:03}.png")
                page.wait_for_timeout(60)
            page.locator("#playBtn").click()
            subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-framerate", "9",
                "-i", str(Path(frames) / "%03d.png"), "-vf",
                "split[a][b];[a]palettegen[p];[b][p]paletteuse", str(artifacts / "note-follow.gif")], check=True)
            seek_to(bar_seconds * 18.4)
    page.set_viewport_size({"width": 390, "height": 844})
    expect(systems).to_have_count(2)
    assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
    page.emulate_media(reduced_motion="reduce")
    expect(note).to_be_visible()
    expect(note).to_have_css("animation-name", "none")
    check_score_above_piano()
    page.locator(".roll-card").screenshot(path=artifacts / "follow-score-mobile.png")
    page.get_by_role("button", name="查看谱面").click()
    expect(page.locator(".svg-sheet-page svg").first).to_be_visible()
    page.get_by_role("button", name="试听与导出").click()
    expect(mark).to_have_attribute("data-bar", "11")

    # A short custom score exercises browser engraving and avoids padding blank rows.
    page.get_by_role("link", name="乐谱编辑").click()
    page.locator("#lyEditor").fill((root / "catalog/seed/files/short_etude.ly").read_text() + "\n% follow score E2E")
    page.locator("#renderBtn").click()
    page.wait_for_function("location.hash === '#studio' || document.querySelector('#errBox')", timeout=180000)
    assert page.url.endswith("#studio"), page.locator("#errBox").inner_text()
    expect(systems).to_have_count(1, timeout=120000)
    expect(mark).to_have_attribute("data-bar", "1")
    seek.press("End")
    expect(mark).to_have_attribute("data-bar", "4")

    page.locator(".cue-chip").first.click()
    expect(page.locator("#playBtn")).to_have_text("暂停")
    expect(mark).to_have_attribute("data-bar", "3", timeout=6000)
    page.locator("#stopBtn").click()

    # Each bar has one identifiable attack. Use the exported performance MIDI as
    # an independent clock, including all three passes and both alternative endings.
    page.get_by_role("link", name="乐谱编辑").click()
    page.locator("#lyEditor").fill(r"""
\version "2.24.3"
theme = \absolute {
  \time 4/4 \tempo 4=100
  \repeat volta 3 { c'1 \break d'1 \pageBreak }
  \alternative { \volta 1,2 { e'1 \break } \volta 3 { f'1 \break } }
  g'1
}
\score { \new Staff \theme \layout {} }
\score { \new Staff \unfoldRepeats \theme \midi {} }
""")
    page.locator("#renderBtn").click()
    page.wait_for_function("location.hash === '#studio' || document.querySelector('#errBox')", timeout=180000)
    assert page.url.endswith("#studio"), page.locator("#errBox").inner_text()
    expect(systems).to_have_count(2, timeout=120000)
    for track in ["AI 演绎", "琶音还原版"]:
        page.get_by_role("button", name=track, exact=True).click()
        with page.expect_download() as download:
            page.locator("#dlMidiBtn").click()
        decode = """const fs = require('node:fs'), {Midi} = require('@tonejs/midi');
          const midi = new Midi(fs.readFileSync(process.argv[1]));
          console.log(JSON.stringify(midi.tracks[0].notes.map(n => [n.midi, n.time])));"""
        notes = json.loads(subprocess.check_output(
            ["node", "-e", decode, str(download.value.path())], cwd=root))
        assert [pitch for pitch, time in notes] == [60, 62, 64, 60, 62, 64, 60, 62, 65, 67]
        rows = {60: 1, 62: 2, 64: 3, 65: 4, 67: 5}
        for i, (pitch, onset) in enumerate(notes):
            if i:
                seek_to(onset - 0.16)
                expect(mark.locator("..")).to_have_attribute("data-row", str(rows[notes[i - 1][0]]))
            seek_to(onset + 0.16)
            expect(mark.locator("..")).to_have_attribute("data-row", str(rows[pitch]))
            expect(systems.first).to_have_attribute("data-row", str(rows[pitch]))
            if i + 1 < len(notes):
                expect(systems).to_have_count(2)
                expect(systems.last).to_have_attribute("data-row", str(rows[notes[i + 1][0]]))
            else:
                expect(systems).to_have_count(1)
        # From the ending on the second pass, tap the preview to enter the next repeat.
        seek_to(notes[5][1] + 0.2)
        expect(systems.last).to_have_attribute("data-row", "1")
        systems.last.locator(".score-note-hit").first.tap()
        page.wait_for_function("t => Math.abs(+document.querySelector('#seekSlider').value-t)<0.12", arg=notes[6][1])
        expect(mark).to_have_attribute("data-bar", "1")
        expect(page.locator("#playBtn")).to_have_text("播放")
        systems.first.locator(".score-note-hit").first.click()
        page.wait_for_function("t => Math.abs(+document.querySelector('#seekSlider').value-t)<0.12", arg=notes[6][1])
        page.get_by_role("button", name="查看谱面").click()
        page.get_by_role("button", name="放大").click()
        page.locator(".svg-sheet-page .score-note-hit[data-seek-bar='4']").first.click()
        page.wait_for_function("t => Math.abs(+document.querySelector('#seekSlider').value-t)<0.12", arg=notes[8][1])
        page.get_by_role("button", name="试听与导出").click()
        expect(systems.first).to_have_attribute("data-row", "4")
    # A MusicXML chord, rest and half note exercise OSMD's independent geometry and clock.
    page.get_by_role("link", name="乐谱编辑").click()
    page.locator("#fileInput").set_input_files({
        "name": "cue-rest.musicxml", "mimeType": "application/xml", "buffer": b"""
<score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name>
</score-part></part-list><part id="P1"><measure number="1"><attributes><divisions>1</divisions>
<time><beats>4</beats><beat-type>4</beat-type></time></attributes><direction><sound tempo="60"/></direction>
<note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>
<note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>
<note><rest/><duration>1</duration><type>quarter</type></note>
<note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><type>half</type></note>
</measure></part></score-partwise>"""})
    expect(page.locator("#importedScoreCard")).to_contain_text("cue-rest")
    choose_option(page.locator("#performanceModel"), "virtuosonet")
    page.locator("#renderBtn").click()
    page.wait_for_url("**/#studio", timeout=180000)
    page.get_by_role("button", name="原谱演奏", exact=True).click()
    expect(systems).to_have_count(1, timeout=120000)
    seek_to(0.2)
    expect(note).to_have_attribute("data-onset", "0")
    seek_to(1.2)
    expect(note).to_have_count(0)
    seek_to(2.2)
    expect(note).to_have_attribute("data-onset", "0.5")
    # Stay paused on keyboard seek; touch a chord during playback without interrupting playback.
    hits = systems.first.locator(".score-note-hit")
    expect(hits).to_have_count(2)
    hits.first.focus()
    page.keyboard.press("ArrowRight")
    expect(hits.last).to_be_focused()
    expect(hits.last).to_have_css("outline-style", "none")
    expect(hits.last).to_have_css("fill-opacity", "1")
    assert hits.last.evaluate("el => el.matches(':focus-visible') && getComputedStyle(el).fill.includes('url(')")
    page.keyboard.press("Space")
    expect(seek).to_have_value("2")
    expect(page.locator("#playBtn")).to_have_text("播放")
    page.locator("#playBtn").click()
    hits.first.tap()
    page.wait_for_function("Number(document.querySelector('#seekSlider').value) < 0.6")
    expect(page.locator("#playBtn")).to_have_text("暂停")
    page.wait_for_function("Number(document.querySelector('#seekSlider').value) >= 0.6")
    page.locator("#playBtn").click()
    hits.last.click()
    expect(seek).to_have_value("2")
    expect(note).to_have_attribute("data-onset", "0.5")
    # A pointer-focused note should look exactly like the same paused note without focus.
    for activate in (hits.last.tap, hits.last.click):
        activate()
        expect(hits.last).to_be_focused()
        expect(hits.last).to_have_css("outline-style", "none")
        expect(hits.last).to_have_css("fill-opacity", "0")
        focused = follow.screenshot(path=artifacts / "clicked-note-mobile.png")
        hits.last.evaluate("el => el.blur()")
        page.mouse.move(0, 0)
        assert follow.screenshot() == focused, "Pointer focus or hover painted over the score"

    (artifacts/"note-seek.json").write_text(json.dumps({
        "source":page.url, "repeatPasses":3, "comparedAgainst":"exported performance MIDI",
        "fullScoreZoom":"115%","pausedAtSeconds":float(seek.input_value()), "printedOnset":note.get_attribute("data-onset"),
        "chordTouchDuringPlayback": True, "keyboard": True,
    }, indent=2))
    browser.close()
print("Follow-score E2E passed. Screenshots in", artifacts)
