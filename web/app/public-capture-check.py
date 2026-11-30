"""Chromium end-to-end check for the standalone app. Serve only synthetic data over loopback."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import json
import os
import re
import shutil
import subprocess
import tempfile
import uuid

os.environ["PLAYWRIGHT_NODEJS_PATH"] = shutil.which("node") or "node"
from playwright.sync_api import expect, sync_playwright

APP = Path(__file__).resolve().parent
URL = "https://share.gemini.google/syntheticAb12"
MARKERS = [f"TURN-{i:04d}-END" for i in range(321)]
WARNING = "External attachment bytes are unavailable."
STAMP = "2026-01-01T12:00:00.000Z"
def sample():
    messages = []
    for index, marker in enumerate(MARKERS):
        messages.append({"id": str(uuid.uuid4()), "index": index, "role": "assistant" if index % 2 else "user",
                         "segments": [{"type": "text", "text": marker},
                                      {"type": "source_record", "original_json": json.dumps({"raw": marker})}]})
    session = {"id": str(uuid.uuid4()), "title": "Synthetic transcript", "provider": "gemini",
               "source_url": URL, "created_at": STAMP, "imported_at": STAMP, "updated_at": STAMP, "x_capture": {"partial": True, "coverage": "All visible turns were captured.", "warnings": [WARNING]}, "messages": messages}
    return {"format": "sessionvault-interchange", "version": 1, "kind": "session",
            "exported_at": STAMP, "projects": [], "sessions": [session]}

class Static(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

def run():
    doc = sample()
    expected_roles = [("Assistant" if i % 2 else "User", mark) for i, mark in enumerate(MARKERS)]
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run([str(APP.parent / "node_modules/.bin/vite"), "build", "--mode", "browser-vault", "--outDir", folder], cwd=APP, check=True)
        server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Static, directory=folder))
        Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(executable_path=shutil.which("chromium"))
                context = browser.new_context(permissions=["clipboard-read", "clipboard-write"], accept_downloads=True)
                context.add_init_script("window.requestIdleCallback = () => 1; window.cancelIdleCallback = () => {};")
                external_requests = []
                capture_requests = []
                def respond(route):
                    if route.request.url == origin + "/api/public-capture":
                        assert route.request.method == "POST" and route.request.post_data_json == {"url": URL}
                        capture_requests.append(URL)
                        if len(capture_requests) == 1:
                            route.fulfill(status=422, json={"error": {"code": "unavailable", "message": "No public turns available."}})
                        else:
                            route.fulfill(json={"session": doc, "warnings": [WARNING]})
                    elif route.request.url.startswith(origin + "/"):
                        route.continue_()
                    else:
                        external_requests.append(route.request.url)
                        route.abort()
                context.route("**/*", respond)
                page = context.new_page()
                page.goto(origin)
                form = page.get_by_role("form", name="Capture a public conversation")
                expect(form).to_be_visible()
                form.get_by_role("textbox").fill(URL)
                submit = form.get_by_role("button", name="Capture conversation")
                submit.click()
                expect(form.get_by_role("alert")).to_have_text("No public turns available.")
                form.get_by_text("Other ways to capture").click()
                expect(form.get_by_role("link", name="download SessionVault Capture")).to_have_attribute("download", "")
                submit.click()
                expect(page.locator(".session-header__title")).to_have_text("Synthetic transcript")
                expect(page.get_by_label("Capture coverage")).to_contain_text(WARNING)
                expect(page.locator(".bubble")).to_have_count(40)
                page.get_by_role("button", name="Copy transcript", exact=True).click()
                copied = page.evaluate("navigator.clipboard.readText()")
                assert re.findall(r"TURN-\d{4}-END", copied) == MARKERS
                assert re.findall(r"## (User|Assistant)\n\n(TURN-\d{4}-END)", copied) == expected_roles
                assert WARNING in copied
                assert "source_record" not in copied and "original_json" not in copied
                with page.expect_download() as event:
                    page.get_by_role("button", name="Download transcript Markdown").click()
                assert Path(event.value.path()).read_text() == copied
                page.get_by_role("button", name="Discuss transcript").click()
                page.get_by_role("textbox", name="Your question").fill("Where did we leave off?")
                page.get_by_role("button", name="Copy for another model").click()
                prompt = page.evaluate("navigator.clipboard.readText()")
                assert "Where did we leave off?" in prompt and copied in prompt
                with tempfile.NamedTemporaryFile(suffix=".pdf") as pdf:
                    page.pdf(path=pdf.name)
                    text = subprocess.check_output(["pdftotext", "-layout", pdf.name, "-"], text=True)
                    assert re.findall(r"TURN-\d{4}-END", text) == MARKERS
                    assert "Copy transcript" not in text and "Your question" not in text
                page.reload()
                expect(page.locator(".session-header__title")).to_have_text("Synthetic transcript")
                page.get_by_text("Original records and exports").click()
                page.get_by_label("Show original records in transcript").check()
                expect(page.locator(".bubble").first.get_by_text("Source record", exact=True)).to_be_visible()
                page.set_viewport_size({"width": 375, "height": 812})
                expect(page.get_by_role("button", name="Copy transcript")).to_be_in_viewport()
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                assert capture_requests == [URL, URL] and external_requests == []
                browser.close()
        finally:
            server.shutdown()
            server.server_close()
    print("PASS standalone public-link recovery, capture, reload, one-click copy, Markdown, print, model handoff and original records; 321 turns once and in order, 40 initially rendered.")

if __name__ == "__main__":
    run()
