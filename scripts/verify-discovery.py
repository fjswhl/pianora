"""Exercise the published catalog and real audio. Run with a URL and artifact directory."""
import json
import os
import re
import sys
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from control_actions import choose_option

url, destination = sys.argv[1:]
out = Path(destination)
out.mkdir(parents=True, exist_ok=True)
report = {}
with sync_playwright() as p:
    browser = p.chromium.launch(channel=os.getenv("PIANORA_BROWSER", "chrome"))
    page = browser.new_page(viewport={"width": 1280, "height": 900})
    page.goto(url + "/#library")
    button = lambda name: page.get_by_role("button", name=name, exact=True)
    def clean():
        button("清除筛选").click()
    def playing():
        page.wait_for_function("document.querySelector('audio')?.currentTime > 0.12")
        return page.locator("audio").evaluate("(a) => ({url:a.currentSrc, seconds:a.duration})")
    button("巴洛克时期").focus()
    page.keyboard.press("Enter")
    expect(button("巴洛克时期")).to_have_attribute("aria-pressed", "true")
    button("按体裁").click()
    button("前奏曲").click()
    expect(page.locator(".score-card").filter(has_text="BWV").first).to_be_visible()
    choose_option(page.locator("#catalogComposer"), "Mozart")
    expect(page.get_by_text("没有符合这些条件的曲谱。")).to_be_visible()
    clean()
    button("按时期").click()
    button("浪漫时期").click()
    more = button("更多曲谱")
    expect(page.locator(".score-card").first).to_be_visible()
    if more.is_visible():
        before = page.locator(".score-card").count()
        more.click()
        expect(page.locator(".score-card").nth(before)).to_be_visible()
    report["period"] = page.locator(".shelf > header").inner_text()
    page.evaluate("scrollTo({top:0,behavior:'instant'})")
    page.screenshot(path=out / "period.png")
    clean()
    page.locator(".discovery-refine summary").click()
    choose_option(page.get_by_role("combobox", name="调性", exact=True), "C-major")
    choose_option(page.get_by_role("combobox", name="起始拍号"), "4/4")
    expect(page.locator(".score-card").filter(has_text="BWV 772").first).to_be_visible()
    clean()
    page.locator(".discovery-refine summary").click()
    button("按练习目标").click()
    button("声部独立").click()
    expect(page.get_by_text("第 1–2 小节", exact=True).first).to_be_visible()
    button("试听片段").first.click()
    report["practice"] = playing()
    button("演绎对照").click()
    # An explicit practice goal survives switching views. Clear to browse all comparisons.
    if button("清除筛选").is_visible():
        clean()
        button("演绎对照").click()
    report["takes"] = []
    for name in ["保持原速", "末拍放慢", "两小节渐慢"]:
        button(name).click()
        expect(button(name)).to_have_attribute("aria-pressed", "true")
        report["takes"].append(playing())
    assert len(set(t["url"] for t in report["takes"])) == 3
    assert report["takes"][0]["seconds"] < report["takes"][1]["seconds"] < report["takes"][2]["seconds"]
    page.set_viewport_size({"width":390,"height":844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.locator(".discovery").scroll_into_view_if_needed()
    page.screenshot(path=out / "comparison-mobile.png", full_page=True)
    page.locator(".score-card").first.click()
    page.wait_for_url("**/#editor")
    expect(page.locator("#lyEditor")).to_have_value(re.compile("BWV 846"), timeout=30000)
    browser.close()
(out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
