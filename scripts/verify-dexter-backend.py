"""Generate the same take on WebGPU, CPU and after an actual GPU device loss."""
import argparse
import json
import time
from collections import Counter
from pathlib import Path

import mido
from playwright.sync_api import sync_playwright
from control_actions import choose_option

parser = argparse.ArgumentParser()
parser.add_argument("--url", required=True)
parser.add_argument("--output", type=Path, required=True)
parser.add_argument("--cases", nargs="+", choices=["gpu", "cpu", "loss"], default=["gpu", "cpu", "loss"])
args = parser.parse_args()
args.output.mkdir(parents=True, exist_ok=True)
source = Path("artifacts/browser-models/inputs/classical.mid")

# Destroy the worker's real device just after completing its first denoising step.
device_loss = """
const requestDevice = GPUAdapter.prototype.requestDevice;
let device;
GPUAdapter.prototype.requestDevice = async function(...args) {
  device = await requestDevice.apply(this, args);
  return device;
};
const post = self.postMessage.bind(self);
self.postMessage = (msg, ...args) => {
  if (device && msg.status === 'progress' && !msg.loading && msg.done === 1) {
    device.destroy();
    device = null;
    console.info('qa-destroyed-device');
  }
  return post(msg, ...args);
};
"""
def strikes(midi):
    return [msg for msg in mido.MidiFile(midi) if msg.type == "note_on" and msg.velocity]


report = {}
with sync_playwright() as pw:
    for case in args.cases:
        browser = pw.chromium.launch(channel="chrome")
        context = browser.new_context(service_workers="block")
        page = context.new_page()
        console = []
        page.on("console", lambda msg: console.append(msg.text))
        if case == "cpu":
            page.add_init_script("Object.defineProperty(navigator,'gpu',{value:undefined})")
        if case == "loss":
            def instrument(route):
                response = route.fetch()
                # This script is the performance worker entry, not a page dependency.
                code = response.text()
                if "Non-finite model prediction" in code:
                    code = device_loss + code
                route.fulfill(response=response, body=code)
            context.route("**/assets/worker-*.js", instrument)
        page.goto(args.url.rstrip("/") + "/#editor")
        page.locator("#fileInput").set_input_files(source)
        page.locator("#importedScoreCard").wait_for()
        choose_option(page.locator("#performanceModel"), "dexter")
        start = time.monotonic()
        page.locator("#renderBtn").click()
        page.wait_for_function("location.hash === '#studio' || document.querySelector('#errBox')", timeout=600000)
        assert page.url.endswith("#studio"), page.locator("#errBox").inner_text()
        seconds = round(time.monotonic() - start, 2)
        record = page.locator(".generation-record")
        record.locator("summary").click()
        stage = record.locator("li").filter(has_text="DExter").inner_text()
        assert ("WebGPU" if case == "gpu" else "WASM") in stage, stage
        if case == "loss":
            assert "qa-destroyed-device" in console, console
        with page.expect_download() as download:
            page.locator("#dlMidiBtn").click()
        path = args.output / f"{case}.mid"
        download.value.save_as(path)
        events = strikes(path)
        assert Counter(e.note for e in events) == Counter(e.note for e in strikes(source))
        assert len(set(e.velocity for e in events)) > 1
        report[case] = {"seconds": seconds, "stage": stage, "notes": len(events)}
        print(case, report[case], flush=True)
        browser.close()
if "cpu" in report and "loss" in report:
    assert (args.output / "cpu.mid").read_bytes() == (args.output / "loss.mid").read_bytes()
(args.output / "results.json").write_text(json.dumps(report, indent=2) + "\n")
