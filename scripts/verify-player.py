"""Generate a short piano take, operate the record player and capture its responsive layout."""
import argparse
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from control_actions import choose_option

parser = argparse.ArgumentParser()
parser.add_argument("--url", required=True)
parser.add_argument("--output", type=Path, required=True)
args = parser.parse_args()
args.output.mkdir(exist_ok=True, parents=True)
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome")
    page = browser.new_page(viewport={"width": 1440, "height": 900}, locale="zh-CN")
    page.goto(args.url.rstrip("/") + "/#editor")
    choose_option(page.locator("#performanceModel"), "virtuosonet")
    page.locator("#renderBtn").click()
    page.wait_for_url("**/#studio", timeout=180000)
    player = page.locator(".player")
    disc = player.locator(".vinyl-disc")
    play = player.locator("#playBtn")
    seek = player.locator("#seekSlider")
    expect(play).to_be_enabled(timeout=120000)
    expect(disc).to_have_css("animation-play-state", "paused")
    play.click()
    expect(play).to_have_text("暂停")
    expect(disc).to_have_css("animation-play-state", "running")
    page.wait_for_function("Number(document.querySelector('#seekSlider').value) > 0.2")
    play.click()
    expect(disc).to_have_css("animation-play-state", "paused")
    seek.fill("1.5")
    expect(seek).to_have_value("1.5")
    for width in (1440, 390, 320):
        page.set_viewport_size({"width": width, "height": 800})
        for control in (disc, play, seek, player.locator("#stopBtn"), player.locator("#timeTxt")):
            box = control.bounding_box()
            assert box and 0 <= box["x"] < box["x"] + box["width"] <= width + 1
        player.screenshot(path=args.output / f"player-{width}.png")
    page.emulate_media(reduced_motion="reduce")
    play.click()
    expect(disc).to_have_css("animation-name", "none")
    player.locator("#stopBtn").click()
    expect(play).to_have_text("播放")
    expect(seek).to_have_value("0")
    browser.close()
