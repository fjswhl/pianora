"""Run against a populated catalog and save browser evidence for the three library views."""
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
    def button(name):
        return page.get_by_role("button", name=name, exact=True)
    def field(name):
        return page.get_by_role("combobox", name=name, exact=True)
    def playing():
        page.wait_for_function("document.querySelector('audio')?.currentTime > 0.12")
        return page.locator("audio").evaluate("(a) => ({url:a.currentSrc, seconds:a.duration})")
    def fits():
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    shelf = page.locator(".shelf")
    expect(shelf.get_by_role("combobox", name="作曲家")).to_be_visible()
    expect(page.locator(".library aside")).to_have_count(0)
    field("音乐时期").press("Enter")
    page.get_by_role("option", name=re.compile("巴洛克时期")).press("Enter")
    choose_option(field("体裁"), "prelude")
    expect(page.locator(".score-card").filter(has_text="BWV").first).to_be_visible()
    choose_option(field("作曲家"), "Mozart")
    expect(field("作品集")).to_be_enabled()
    expect(page.get_by_text("没有符合这些条件的曲谱。")).to_be_visible()
    button("清除筛选").click()
    choose_option(field("作曲家"), "Bach")
    choose_option(field("作品集"), "平均律钢琴曲集 I")
    choose_option(field("音乐时期"), "baroque")
    expect(page.locator(".score-card").filter(has_text="WTC I").first).to_be_visible()
    report["combinedFilters"] = shelf.locator("header").inner_text()
    page.screenshot(path=out / "catalog-desktop.png")
    button("练习片段").click()
    button("声部独立").click()
    expect(page.get_by_text("第 1–2 小节", exact=True).first).to_be_visible()
    button("试听片段").first.click()
    report["practice"] = playing()
    button("演绎对照").click()
    assert page.locator("audio").evaluate("a => a.paused")
    report["takes"] = []
    for name in ["保持原速", "末拍放慢", "两小节渐慢"]:
        button(name).click()
        expect(button(name)).to_have_attribute("aria-pressed", "true")
        report["takes"].append(playing())
    lengths = [take["seconds"] for take in report["takes"]]
    assert lengths[0] < lengths[1] < lengths[2]
    button("找曲谱").click()
    expect(field("作曲家")).to_have_attribute("data-value", "Bach")
    expect(field("作品集")).to_have_attribute("data-value", "平均律钢琴曲集 I")
    expect(field("音乐时期")).to_have_attribute("data-value", "baroque")
    button("清除筛选").click()
    expect(field("作品集")).to_have_count(0)
    choose_option(field("音乐时期"), "romantic")
    more = button("更多曲谱")
    expect(more).to_be_visible()
    before = page.locator(".score-card").count()
    more.click()
    expect(page.locator(".score-card").nth(before)).to_be_visible()
    button("清除筛选").click()
    page.set_viewport_size({"width":390,"height":844})
    button("更多筛选").click()
    choose_option(field("调性"), "C-major")
    choose_option(field("起始拍号"), "4/4")
    expect(page.locator(".score-card").filter(has_text="BWV 772").first).to_be_visible()
    fits()
    button("更多筛选").click()
    choose_option(field("作曲家"), "Bach")
    page.evaluate("scrollTo({top:0,behavior:'instant'})")
    expect(page.locator(".score-card").filter(has_text="BWV 772").first).to_be_visible()
    page.screenshot(path=out / "catalog-mobile.png")
    page.set_viewport_size({"width":320,"height":700})
    fits()
    choose_option(page.locator(".locale-select"), "en")
    expect(field("Musical period")).to_be_visible()
    fits()
    choose_option(page.locator(".locale-select"), "zh-CN")
    button("练习片段").click()
    expect(button("声部独立")).to_have_attribute("aria-pressed", "true")
    button("演绎对照").click()
    fits()
    page.locator(".score-card").first.click()
    page.wait_for_url("**/#editor")
    expect(page.locator("#lyEditor")).to_have_value(re.compile("BWV 846"), timeout=30000)
    browser.close()
(out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
