"""Exercise the shipped extension and the real interchange reader with synthetic public pages."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import tempfile
from threading import Thread
import unittest
import zipfile

from playwright.sync_api import sync_playwright


WEB = Path(__file__).resolve().parents[1]
ORIGIN = "https://sessionvault-continuity.tinytortoise32.chatgpt.site"
SHARE = "https://gemini.google.com/share/synthetic"
PAGE = """<main><share-turn-viewer><div>
<user-query><span>Control label</span><div class="query-text">First prompt</div></user-query>
<response-container><span>Control label</span><message-content><div class="markdown">
<p>Before</p><pre><code class="language-js">let n = 1;\n</code></pre><p>After</p>
</div></message-content></response-container></div></share-turn-viewer>
<share-turn-viewer><div><user-query><div class="query-text">Second prompt</div></user-query>
<response-container><message-content><div class="markdown"><p>Last answer.</p></div></message-content></response-container></div></share-turn-viewer></main>"""


VAULT_PAGE = """<button id="capture">Capture</button><script>
document.querySelector('button').onclick = () => window.postMessage({
  channel:'sessionvault-capture-request',id:'synthetic',url:'https://share.gemini.google/synthetic'}, location.origin);
window.addEventListener('message',e=>{
  if(e.data.channel==='sessionvault-capture-response') window.answer=e.data.response;
});</script>"""


class PublicPages(BaseHTTPRequestHandler):
    def do_GET(self):
        host = self.headers.get("Host", "").split(":")[0]
        if host == "share.gemini.google" and self.path == "/synthetic":
            self.send_response(302)
            self.send_header("Location", SHARE)
            self.end_headers()
            return
        if "https://" + host == ORIGIN and self.path == "/":
            page = VAULT_PAGE
        elif host == "gemini.google.com" and self.path in ("/share/synthetic", "/app/private"):
            page = PAGE
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(page.encode())

    def log_message(self, *_):
        pass


def local_public_pages(temp):
    # Chromium opens extension-created tabs before Playwright can route their initial request.
    # Use an isolated loopback HTTPS server for the published-origin bridge and the share redirect.
    cert = temp / "cert.pem"
    key = temp / "key.pem"
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-subj", "/CN=localhost", "-out", str(cert), "-keyout", str(key)],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), PublicPages)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    Thread(target=server.serve_forever, daemon=True).start()
    return server


class ExtensionTest(unittest.TestCase):
    def test_downloadable_package_and_live_extension_bridge(self):
        with tempfile.TemporaryDirectory(prefix="sv-extension-") as path:
            temp = Path(path)
            archive = temp / "capture.zip"
            build = ["node", "browser-capture/build.ts", str(archive)]
            subprocess.run(build, cwd=WEB, check=True)
            first_build = archive.read_bytes()
            subprocess.run(build, cwd=WEB, check=True)
            self.assertEqual(archive.read_bytes(), first_build)
            unpacked = temp / "extension"
            with zipfile.ZipFile(archive) as packed:
                packed.extractall(unpacked)
                self.assertIn("capture-page.js", packed.namelist())
                self.assertIn("service.js", packed.namelist())
            if shutil.which("node") and not os.environ.get("PLAYWRIGHT_NODEJS_PATH"):
                os.environ["PLAYWRIGHT_NODEJS_PATH"] = shutil.which("node")
            server = local_public_pages(temp)
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
            resolver = f"--host-resolver-rules=MAP * 127.0.0.1:{server.server_port}"
            with sync_playwright() as playwright:
                context = playwright.chromium.launch_persistent_context(
                    str(temp / "profile"), executable_path=shutil.which("chromium"),
                    headless=True, ignore_default_args=["--disable-extensions"],
                    args=[f"--disable-extensions-except={unpacked}", f"--load-extension={unpacked}",
                          resolver, "--no-proxy-server", "--ignore-certificate-errors"],
                )
                try:
                    vault_page = context.new_page()
                    vault_page.goto(ORIGIN)
                    vault_page.wait_for_function("document.documentElement.dataset.sessionvaultCapture === '1'")
                    vault_page.locator("#capture").click()
                    vault_page.wait_for_function("window.answer", polling=150, timeout=25000)
                    answer = vault_page.evaluate("window.answer")
                    self.assertNotIn("error", answer, answer)
                    doc = answer["session"]
                    session = doc["sessions"][0]
                    self.assertEqual(session["source_url"], SHARE)
                    self.assertEqual(session["provider"], "gemini")
                    self.assertEqual([m["role"] for m in session["messages"]], ["user", "assistant"] * 2)
                    self.assertEqual([s["text"] for s in session["messages"][1]["segments"]], ["Before", "let n = 1;\n", "After"])
                    self.assertEqual(session["messages"][-1]["segments"][0]["text"], "Last answer.")
                    self.assertNotIn("Control label", json.dumps(doc))
                    self.assertFalse(session["x_capture"]["partial"])
                    # The same interchange document is used by the popup download and by the bridge.
                    validator = """import {readFileSync} from 'node:fs';
                    import {emptyVault,importDocument,sessionContextPack} from '@sessionvault/core';
                    const result=importDocument(emptyVault(),JSON.parse(readFileSync(0,'utf8')),
                      {now:new Date(),newId:()=>crypto.randomUUID()});
                    if(!result.ok) process.exit(1);
                    const pack=sessionContextPack(result.vault.sessions[0],{timeZone:'UTC',preserveRecords:true});
                    if (!pack.includes('let n = 1;') || !pack.includes('Last answer.')) process.exit(2);"""
                    subprocess.run(["node", "--input-type=module", "-e", validator], cwd=WEB, input=json.dumps(doc), text=True, check=True)
                    # Read via the actual popup module and save its native downloadable file.
                    worker = context.service_workers[0]
                    popup = context.new_page()
                    popup.goto(worker.url.replace("service.js", "popup.html"))
                    worker.evaluate("""async () => {
                        const [provider] = await chrome.tabs.query({url:"https://gemini.google.com/*"});
                        await chrome.tabs.update(provider.id,{active:true});
                    }""")
                    popup.locator("#capture").evaluate("el => el.click()")
                    popup.locator("#download").wait_for(state="visible")
                    with popup.expect_download() as item:
                        popup.locator("#download").evaluate("el => el.click()")
                    downloaded = json.loads(Path(item.value.path()).read_text())
                    self.assertTrue(item.value.suggested_filename.endswith(".session.json"))
                    self.assertEqual(session["messages"][-1]["segments"], downloaded["sessions"][0]["messages"][-1]["segments"])
                    self.assertEqual(downloaded["sessions"][0]["source_url"], SHARE)
                    # The packaged script itself checks the captured tab as well as the extension caller.
                    private_page = context.new_page()
                    private_page.goto("https://gemini.google.com/app/private")
                    self.assertEqual(private_page.evaluate((unpacked / "capture-page.js").read_text()), {"error": "not_public_share"})
                    private_page.goto(SHARE)
                    private_page.set_content("<main><user-query><div class='query-text'>Only prompt</div></user-query></main>")
                    partial = private_page.evaluate((unpacked / "capture-page.js").read_text())
                    self.assertTrue(partial["partial"])
                    self.assertIn("one_role_only", partial["warnings"])
                    private_page.set_content("<body><main>Loading shared conversation…</main></body>")
                    self.assertEqual(private_page.evaluate((unpacked / "capture-page.js").read_text()), {"error": "no_readable_turns"})
                finally:
                    context.close()


if __name__ == "__main__":
    unittest.main()
