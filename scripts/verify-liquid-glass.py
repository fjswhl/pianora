"""Usage: python scripts/verify-liquid-glass.py URL OUTPUT (requires Playwright and Chrome)."""
import json
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

url, output = sys.argv[1:]
out = Path(output)
out.mkdir(parents=True, exist_ok=True)
results = []
with sync_playwright() as pw:
    for mode, flags in [('webgl', ['--enable-unsafe-swiftshader']), ('fallback', ['--disable-webgl'])]:
        browser = pw.chromium.launch(channel='chrome', args=flags)
        for width, height in [(1360, 900), (390, 844)]:
            page = browser.new_page(viewport=dict(width=width, height=height), has_touch=width < 500)
            errors = []
            page.on('pageerror', lambda err: errors.append(str(err)))
            page.goto(url.rstrip('/') + '/#library')
            expect(page.locator('.score-card').first).to_be_visible(timeout=30000)
            expect(page.locator('filter[id^="pianora-glass-"] feDisplacementMap')).to_have_count(3)
            # Check both optical paths: live WebGL hosts and the shared DOM material.
            def material(selector, kind):
                el = page.locator(selector).first
                assert kind in el.evaluate("el => getComputedStyle(el).backdropFilter"), selector

            material(".shelf", "pianora-glass-pane")
            material(".score-card", "pianora-glass-control")
            page.locator("#catalogComposer").press("Enter")
            material(".choice-menu", "pianora-glass-pane")
            material(".choice-option", "pianora-glass-control")
            page.keyboard.press("Escape")
            expect(page.locator("#catalogComposer")).to_be_focused()
            active = page.locator('nav [aria-current]')
            if mode == 'webgl':
                expect(active).to_have_attribute('data-glass-ready', '')
            else:
                expect(active.locator('canvas')).to_have_count(1)
                expect(page.locator('[data-glass-ready]')).to_have_count(0)
                assert active.evaluate("el => getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)'")
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            # React hoists the glass stylesheet. Preflight must still come before app spacing.
            assert page.locator('.score-card').first.evaluate("el => parseFloat(getComputedStyle(el).paddingTop) > 0")
            page.screenshot(path=out / f'library-{mode}-{width}.png')
            page.emulate_media(reduced_motion='reduce')
            expect(active.locator('canvas')).to_have_count(0)
            page.locator('nav a[href="#editor"]').press('Enter')
            expect(page.locator('#lyEditor')).not_to_have_value('', timeout=30000)
            material("#lyEditor", "pianora-glass-control")
            page.locator(".advanced summary").click()
            material("#seed", "pianora-glass-control")
            material("#cfmSteps", "pianora-glass-control")
            page.screenshot(path=out / f'editor-{mode}-{width}.png')
            assert not errors, errors
            results.append(dict(material=mode, width=width, reducedMotion=True))
            page.close()
        browser.close()
(out / 'materials.json').write_text(json.dumps(results, indent=2) + '\n')
