"""Run against a populated public recording URL and save the mobile playback evidence."""
import json
import sys
from pathlib import Path
from urllib.parse import urljoin

from playwright.sync_api import expect, sync_playwright

url, destination = sys.argv[1:]
out = Path(destination)
out.mkdir(parents=True, exist_ok=True)
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel='chrome')
    page = browser.new_page(viewport={'width': 390, 'height': 844}, has_touch=True, locale='zh-CN')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    assert page.goto(url).status == 200
    expect(page.get_by_role('heading')).to_be_visible()
    page.get_by_role('button', name='播放', exact=True).tap()
    audio = page.locator('audio')
    expect(audio).not_to_have_js_property('currentTime', 0)
    page.get_by_role('button', name='暂停', exact=True).tap()
    seek = page.get_by_role('slider', name='播放位置')
    seek.press('Home')
    seek.press('ArrowRight')
    expect(seek).to_have_value('0.1')
    page.get_by_role('combobox').click()
    page.get_by_role('option', name='1.5×').click()
    page.get_by_role('button', name='静音').click()
    assert audio.evaluate('a => a.paused && a.playbackRate === 1.5 && a.muted')
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    page.screenshot(path=out / 'shared-player.png')
    assert page.goto(urljoin(url, '/p/missing')).status == 404
    expect(page.locator('audio')).to_have_count(0)
    assert not errors, errors
    (out / 'shared.json').write_text(json.dumps(dict(playback=True, seek=True, rate=1.5, mute=True, missingStatus=404, errors=errors)))
    browser.close()
