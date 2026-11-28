"""Run against a built Pianora URL with its model assets. Writes PNGs and a mask comparison."""
import json
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from control_actions import choose_option

out = Path(os.getenv("PIANORA_ARTIFACTS", "artifacts/score-range"))
out.mkdir(parents=True, exist_ok=True)
score = r"""
\version "2.24.3"
phrase = \absolute {
  \time 4/4 \tempo 4=74
  \repeat volta 2 { c'4 d' e' f' | g' a' b' c'' | \break
                    d''4 c'' b' a' | g' f' e' d' | \break }
  c'4 e' g' c'' | c'1
}
\score { \new Staff \phrase \layout {} }
\score { \unfoldRepeats \phrase \midi {} }
"""
snapshot = """async () => {
  const request = r => new Promise((yes,no) => {r.onsuccess=()=>yes(r.result); r.onerror=()=>no(r.error)});
  const db = await request(indexedDB.open('pianora-generations'));
  const sessions = await request(db.transaction('sessions').objectStore('sessions').getAll());
  db.close();
  const t = sessions.at(-1).takes[0];
  return {id:t.id, starts:t.rawNotes.map(n=>n.s), cells:Array.from(t.perfState.allValues)};
}"""

with sync_playwright() as p:
    browser = p.chromium.launch(channel=os.getenv("PIANORA_BROWSER", "chrome"))
    page = browser.new_page(viewport={"width": 1440, "height": 960}, has_touch=True)
    page.goto(os.getenv("PIANORA_URL", "http://127.0.0.1:4275") + "/#editor")
    page.locator("#fileInput").set_input_files({"name":"range.ly","mimeType":"text/plain","buffer":score.encode()})
    choose_option(page.locator("#performanceModel"), "pianoflow")
    page.locator(".advanced summary").click()
    page.locator("#cfmSteps").fill("4")
    choose_option(page.locator("#batchCount"), "1")
    page.locator("#renderBtn").click()
    page.wait_for_url("**/#studio", timeout=240000)
    panel = page.locator(".follow-score")
    choose = panel.get_by_role("button", name="选择小节", exact=True)
    run = panel.get_by_role("button", name="重新生成选区")
    cancel = panel.get_by_role("button", name="取消选择")
    def bar(i):
        return panel.locator(f'[data-occurrence="{i}"]')
    def center(i):
        return bar(i).evaluate("""el => {const r=el.getBoundingClientRect();
          return [r.x+r.width/2,r.y+r.height/2]}""")
    expect(choose).to_be_visible(timeout=120000)
    before = page.evaluate(snapshot)
    # A note still seeks on touch. Jump into the second pass and start playback.
    panel.locator('.score-note-hit[data-seek-bar="2"]').first.tap()
    expect(panel.locator(".follow-highlight")).to_have_attribute("data-bar","2")
    page.locator("#seekSlider").fill(str(round(before["starts"][16]+0.1,1)))
    page.locator("#playBtn").click()
    expect(bar(4)).to_be_visible()
    panel.scroll_into_view_if_needed()
    # Drag backwards across systems during the repeat, selecting printed bars 2 and 3.
    page.mouse.move(*center(6))
    page.mouse.down()
    page.mouse.move(*center(5), steps=12)
    page.mouse.up()
    expect(panel.locator(".range-summary")).to_contain_text("第 2–3 小节")
    expect(page.locator("#playBtn")).to_have_text("暂停")
    panel.screenshot(path=out/"playing-selection.png")
    run.click()
    expect(page.locator("#takesBar .take-card")).to_have_count(2,timeout=120000)
    page.wait_for_function("!document.querySelector('.studio-session > [role=status]')")
    after = page.evaluate(snapshot)
    assert before["id"] != after["id"]
    # Four notes per bar. Only notes 20..27 (second traversal) may change.
    changed = [n for n in range(len(before["starts"])) if
               before["cells"][(n+1)*8:(n+2)*8] != after["cells"][(n+1)*8:(n+2)*8]]
    assert changed and set(changed) <= set(range(20,28)), changed
    expect(panel.locator(".follow-highlight")).to_have_attribute("data-bar","2")
    assert abs(float(page.locator("#seekSlider").input_value()) - after["starts"][20]) < 1.5
    expect(page.locator("#playBtn")).to_have_text("暂停")
    page.locator("#stopBtn").click()
    # Touch taps on the endpoints and keyboard activation provide drag alternatives.
    page.set_viewport_size({"width":390,"height":844})
    panel.scroll_into_view_if_needed()
    cdp = page.context.new_cdp_session(page)
    def touch_drag(start, end, cancel=False):
        x,y = center(start)
        ex,ey = center(end)
        def send(kind, points):
            cdp.send("Input.dispatchTouchEvent", {"type":kind, "touchPoints":points})
        send("touchStart", [{"x":x, "y":y}])
        for i in range(1,9):
            send("touchMove", [{"x":x+(ex-x)*i/8,"y":y+(ey-y)*i/8}])
        send("touchCancel" if cancel else "touchEnd", [])
    touch_drag(0, 1, cancel=True)
    expect(run).to_have_count(0)
    touch_drag(0, 1)
    expect(panel.locator(".range-summary")).to_contain_text("第 1–2 小节")
    cancel.tap()
    choose.tap()
    bar(0).tap()
    bar(2).tap()
    expect(panel.locator(".range-summary")).to_contain_text("第 1–3 小节")
    panel.screenshot(path=out/"touch-selection.png")
    cancel.tap()
    choose.focus()
    page.keyboard.press("Enter")
    expect(bar(0)).to_be_focused()
    page.keyboard.press("Tab")
    expect(bar(1)).to_be_focused()
    page.keyboard.press("Enter")
    bar(3).focus()
    page.keyboard.press("Space")
    expect(panel.locator(".range-summary")).to_contain_text("第 2–4 小节")
    page.keyboard.press("Escape")
    expect(run).to_have_count(0)
    page.get_by_role("button",name="原谱演奏",exact=True).click()
    expect(choose).to_have_count(0)
    (out/"result.json").write_text(json.dumps(dict(changed_note_indices=changed,expected_range=[20,27],
        notes=len(before["starts"]), original_take=before["id"], new_take=after["id"]),indent=2))
    browser.close()
