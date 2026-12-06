"""Check custom menus against a populated catalogue and save desktop/mobile evidence."""
import argparse
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from control_actions import choose_option, menu_option

parser = argparse.ArgumentParser()
parser.add_argument("--url", required=True)
parser.add_argument("--output", type=Path, required=True)
args = parser.parse_args()
args.output.mkdir(parents=True, exist_ok=True)
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome")
    for width, height in [(1280, 800), (390, 844)]:
        page = browser.new_page(viewport={"width": width, "height": height}, locale="zh-CN", has_touch=width < 500, is_mobile=width < 500)
        page.goto(args.url)
        composer = page.locator("#catalogComposer")
        expect(composer).to_have_role("combobox")
        composer.press("Enter")
        menu = page.get_by_role("listbox")
        expect(menu).to_be_visible()
        expect(menu_option(composer, "")).to_have_attribute("aria-selected", "true")
        box = menu.bounding_box()
        assert 0 <= box["x"] and box["x"] + box["width"] <= width + 1
        assert box["y"] >= 0 and box["y"] + box["height"] <= height + 1
        page.screenshot(path=args.output / f"composer-{width}.png")
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Escape")
        expect(composer).to_be_focused()
        expect(composer).to_have_attribute("data-value", "")
        if width < 500:
            composer.tap()
            menu_option(composer, "Bach").tap()
        else:
            composer.press("Enter")
            options = menu.get_by_role("option")
            # Catalog pages arrive asynchronously and can reorder the composer list.
            expect(menu_option(composer, "Bach")).to_be_attached()
            expect(options.first).to_be_focused()
            page.keyboard.press("ArrowDown")
            expect(menu.locator('[role="option"]:focus:not([data-value=""])')).to_have_count(1)
            page.keyboard.press("Enter")
            expect(composer).not_to_have_attribute("data-value", "")
            choose_option(composer, "Bach")
        expect(page.get_by_role("heading", name="巴赫", exact=True)).to_be_visible()
        choose_option(composer, "")
        expect(page.get_by_role("heading", name="精选曲谱")).to_be_visible()
        choose_option(page.locator(".locale-select"), "en")
        expect(page.locator("html")).to_have_attribute("lang", "en")
        page.goto(args.url.rstrip("/") + "/#editor")
        model = page.locator("#performanceModel")
        choose_option(model, "dexter")
        expect(model).to_have_attribute("data-value", "dexter")
        expect(page.locator("select:visible")).to_have_count(0)
        if width == 1280:
            choose_option(model, "virtuosonet")
            page.locator("#renderBtn").click()
            page.wait_for_url("**/#studio", timeout=180000)
            choose_option(page.locator(".locale-select"), "zh-CN")
            degrees = page.get_by_role("checkbox", name="显示级数")
            degrees.press("Space")
            expect(degrees).to_be_checked()
            degrees.press("Space")
            expect(degrees).not_to_be_checked()
            slider = page.locator("#resSlider")
            slider.press("Home")
            slider.press("ArrowRight")
            expect(slider).to_have_value("0.05")
            hall = page.locator("#hallSelect")
            hall.click()
            page.get_by_role("option").nth(1).click()
            expect(page.get_by_role("listbox")).to_have_count(0)
            page.screenshot(path=args.output / "studio-controls.png")
        page.close()
    browser.close()
