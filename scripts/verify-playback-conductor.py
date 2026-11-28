"""Browser E2E for conducting from the listening score and the full score."""
import json
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from control_actions import choose_option

out = Path(os.getenv("PIANORA_ARTIFACTS", "artifacts/playback-conductor"))
out.mkdir(parents=True, exist_ok=True)
score = r"""
\version "2.24.3"
phrase = \absolute { \time 4/4 \tempo 4=140
  \repeat unfold 8 { c'4 d' e' f' | g' a' b' c'' | } }
\score { \new Staff \phrase \layout {} \midi {} }
"""
snapshot = """async () => {
  const req = r => new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error)});
  const db = await req(indexedDB.open('pianora-generations'));
  const sessions = await req(db.transaction('sessions').objectStore('sessions').getAll());
  db.close();
  return sessions.map(s => {
    const take = s.takes[0];
    return {id:take.id,starts:take.rawNotes.map(n=>n.s),cells:Array.from(take.perfState.allValues)};
  });
}"""
with sync_playwright() as p:
    browser = p.chromium.launch(channel=os.getenv("PIANORA_BROWSER", "chrome"))
    page = browser.new_page(viewport={"width":1440, "height":960}, has_touch=True)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(os.getenv("PIANORA_URL","http://127.0.0.1:4275")+"/#editor")
    page.locator("#fileInput").set_input_files({"name":"conduct.ly","mimeType":"text/plain","buffer":score.encode()})
    choose_option(page.locator("#performanceModel"), "pianoflow")
    page.locator(".advanced summary").click()
    page.locator("#cfmSteps").fill("4")
    choose_option(page.locator("#batchCount"), "1")
    page.locator("#renderBtn").click()
    page.wait_for_url("**/#studio",timeout=240000)
    controls = page.locator(".playback-conductor")
    tempo = controls.get_by_role("slider",name="实时速度倍率",exact=True)
    velocity = controls.get_by_role("slider",name="实时强弱情绪",exact=True)
    start = controls.get_by_role("button",name="启动实时指挥演奏")
    save = controls.get_by_role("button",name="停止并保存为版本")
    expect(tempo).to_be_enabled(timeout=120000)
    expect(start).to_have_count(0)
    before = page.evaluate(snapshot)[0]
    page.locator("#seekSlider").fill(str(round(before["starts"][19],1)))
    page.locator("#playBtn").click()
    tempo.press("ArrowRight")
    expect(save).to_be_enabled()
    expect(page.locator(".follow-highlight")).to_be_visible()
    tempo.focus()
    tempo.press("End")
    expect(tempo).to_have_value("1.45")
    velocity.fill("28")
    page.locator(".listening-desk").screenshot(path=out/"listening.png")
    page.get_by_role("button",name="查看谱面",exact=True).click()
    expect(save).to_be_enabled()
    expect(tempo).to_have_value("1.45")
    page.set_viewport_size({"width":390,"height":844})
    # Drag with a real touch pointer while inference is running.
    velocity.evaluate("el=>el.scrollIntoView({block:'center',behavior:'instant'})")
    rect = velocity.bounding_box()
    assert velocity.evaluate("""el=>{const r=el.getBoundingClientRect();return document.elementFromPoint(
        r.x+r.width*.85,r.y+r.height/2) === el}"""), rect
    touch = page.context.new_cdp_session(page)
    for i in range(10):
        point = {"x":rect["x"]+rect["width"]*(.85-.08*i), "y":rect["y"]+rect["height"]/2}
        touch.send("Input.dispatchTouchEvent", {"type":"touchStart" if i==0 else "touchMove","touchPoints":[point]})
    touch.send("Input.dispatchTouchEvent", {"type":"touchEnd","touchPoints":[]})
    expect(velocity).not_to_have_value("28")
    controls.screenshot(path=out/"sheet-mobile.png")
    page.wait_for_function("document.querySelector('#timeTxt').textContent.split('/')[0].trim() > '00:00'")
    save.tap()
    expect(page.locator("#takesBar .take-card")).to_have_count(2)
    expect(controls).to_contain_text("已保存")
    expect(page.locator("#takesBar .take-card").last).to_have_attribute("aria-pressed","true")
    page.wait_for_function("async () => (await ("+snapshot+")()).length === 2")
    after = page.evaluate(snapshot)[-1]
    changed = [i for i in range(len(before["starts"])) if
               before["cells"][8*(i+1):8*(i+2)] != after["cells"][8*(i+1):8*(i+2)]]
    assert changed and min(changed)>=18 and max(changed)<63, changed
    assert len(after["starts"])==64 and not errors, errors
    page.get_by_role("button",name="调整演绎",exact=True).click()
    page.locator('[data-mode="m6"]').click()
    expect(page.locator("#liveTempoSlider")).to_have_value("1.45")
    expect(page.locator("#liveStatus")).to_contain_text("已保存")
    # A paused slider gesture starts at the chosen position, then the end callback
    # persists one take without a separate start or save gesture.
    page.get_by_role("button",name="试听与导出",exact=True).click()
    page.locator("#seekSlider").fill(str(round(after["starts"][-5],1)))
    velocity.press("End")
    expect(save).to_be_enabled()
    expect(page.locator(".player")).to_have_attribute("data-playing","true")
    expect(page.locator("#takesBar .take-card")).to_have_count(3,timeout=30000)
    expect(controls).to_contain_text("已保存")
    page.wait_for_function("async () => (await ("+snapshot+")()).length === 3")
    last = page.evaluate(snapshot)[-1]
    assert last["cells"][:58*8] == after["cells"][:58*8]
    assert last["cells"][-4:] != after["cells"][-4:] and not errors
    (out/"result.json").write_text(json.dumps(dict(note_count=64,changed=changed,original=before["id"],
        recording=after["id"],auto_saved=last["id"],browser_errors=errors),indent=2))
    browser.close()
