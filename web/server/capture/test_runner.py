"""Synthetic capture checks. Never opens a provider page or a personal browser profile."""

import json
import os
from pathlib import Path
import shutil
import select
import signal
import socket
import subprocess
import sys
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import runner


class URLTests(unittest.TestCase):
    def test_supported_share_links(self):
        cases = [
            ("https://chatgpt.com/share/abcdef-123", "chatgpt"),
            ("https://chat.openai.com/share/abcdef-123", "chatgpt"),
            ("https://claude.ai/share/abcdef-123", "claude"),
            ("https://gemini.google.com/share/abcdef123", "gemini"),
            ("https://g.co/gemini/share/abcdef123", "gemini"),
        ]
        for url, provider in cases:
            with self.subTest(url=url):
                self.assertEqual(runner.validate_url(url)["provider"], provider)

    def test_rejects_unsupported_and_credentialed_urls(self):
        cases = [
            "http://chatgpt.com/share/abcdef", "https://chatgpt.com:444/share/abcdef",
            "https://user:password@chatgpt.com/share/abcdef", "https://127.0.0.1/share/abcdef",
            "https://[::1]/share/abcdef", "https://chatgpt.com.evil.invalid/share/abcdef",
            "https://chatgpt.com./share/abcdef", "https://chatgpt.com/c/abcdef",
            "https://chatgpt.com/share/abcdef/other", "https://chatgpt.com/share/%61bcdef",
            "https://gemini.google.com/app/abcdef", "file:///tmp/example", None,
        ]
        for url in cases:
            with self.subTest(url=url), self.assertRaises(runner.CaptureError):
                runner.validate_url(url)

    def test_code_links_have_a_specific_error(self):
        for path in ["session_example", "cshk_example"]:
            with self.assertRaises(runner.CaptureError) as error:
                runner.validate_url("https://claude.ai/code/" + path)
            self.assertEqual(error.exception.code, "signed_in_required")

    def test_ignores_tracking_query_and_fragment(self):
        result = runner.validate_url("https://chatgpt.com/share/abcdef?utm_source=example#fragment")
        self.assertEqual(result["url"], "https://chatgpt.com/share/abcdef")

    def test_every_nonpublic_range_is_rejected(self):
        for network in runner.NON_PUBLIC:
            with self.subTest(network=str(network)):
                self.assertFalse(runner.public_address(str(network.network_address)))
        for address in ["::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:10.2.3.4", "not-an-address"]:
            self.assertFalse(runner.public_address(address))
        self.assertTrue(runner.public_address("8.8.8.8"))
        self.assertTrue(runner.public_address("2606:4700:4700::1111"))

    def test_resolves_once_and_rejects_mixed_public_private_answers(self):
        calls = []

        def resolver(host, port, **_options):
            calls.append(host)
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", port))]

        self.assertEqual(runner.resolve_public("chatgpt.com", resolver), "8.8.8.8")
        self.assertEqual(calls, ["chatgpt.com"])

        def mixed(host, port, **options):
            return resolver(host, port, **options) + [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]

        with self.assertRaises(runner.CaptureError):
            runner.resolve_public("chatgpt.com", mixed)

    def test_resolver_rules_pin_exact_hosts_and_block_every_other_name(self):
        rules = runner.resolver_rules({"chatgpt.com": "8.8.8.8"})
        self.assertEqual(rules, "MAP chatgpt.com 8.8.8.8, MAP * ~NOTFOUND")
        with self.assertRaises(runner.CaptureError):
            runner.resolver_rules({"chatgpt.com": "127.0.0.1"})

    def test_subresources_must_use_a_pinned_public_host(self):
        pinned = {"chatgpt.com": "8.8.8.8"}
        self.assertTrue(runner.allowed_request("https://chatgpt.com/assets/main.js", pinned))
        for url in ["http://chatgpt.com/file", "https://127.0.0.1/", "https://evil.invalid/", "wss://chatgpt.com/", "https://chatgpt.com:8443/", "https://user@chatgpt.com/"]:
            self.assertFalse(runner.allowed_request(url, pinned))

    def test_source_payload_requires_exact_share_endpoint(self):
        target = runner.validate_url("https://chatgpt.com/share/abcdef123")
        self.assertTrue(runner.source_candidate("https://chatgpt.com/backend-api/share/abcdef123", target))
        self.assertTrue(runner.source_candidate("https://chatgpt.com/api/share/abcdef123/messages", target))
        for url in [
            "https://chatgpt.com/api/account/abcdef123", "https://chatgpt.com/api/auth/abcdef123",
            "https://chatgpt.com/api/bootstrap?share=abcdef123", "https://chatgpt.com/api/share/abcdef123/settings",
            "https://chatgpt.com/backend-api/share/other123", "https://chatgpt.com/backend-api/share/prefixabcdef123",
            "https://chatgpt.com/backend-api/share/abcdef123?token=example", "https://evil.invalid/api/share/abcdef123",
            "https://claude.ai/api/share/abcdef123", "https://chatgpt.com/api/share/%61bcdef123",
        ]:
            with self.subTest(url=url):
                self.assertFalse(runner.source_candidate(url, target))

    def test_opaque_json_is_retained_only_without_credential_fields(self):
        self.assertTrue(runner.safe_source_body('{"unknown_schema":{"task":{"input":"example","status":"done"}}}'))
        self.assertFalse(runner.safe_source_body('{"messages":[],"access_token":"example"}'))
        self.assertFalse(runner.safe_source_body('{"nested":{"credentials":{"password":"example"}}}'))
        self.assertFalse(runner.safe_source_body('{"account":{"id":"example"},"bootstrap":{}}'))
        self.assertFalse(runner.safe_source_body('"a string"'))
        self.assertFalse(runner.safe_source_body('<html>not JSON</html>'))

    def test_entrypoint_returns_one_fixed_error_and_no_stderr(self):
        result = subprocess.run([sys.executable, str(runner.HERE / "runner.py")], input='{"url":"https://claude.ai/code/session_example"}', capture_output=True, text=True)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), runner.failure("signed_in_required"))
        self.assertEqual(result.stderr, "")
        result = subprocess.run([sys.executable, str(runner.HERE / "runner.py")], input='{"url":"https://chatgpt.com/share/abcdef","cookies":"private"}', capture_output=True, text=True)
        self.assertEqual(json.loads(result.stdout), runner.failure("invalid_request"))
        self.assertEqual(result.stderr, "")

    def test_cancellation_and_timeout_close_the_owned_browser(self):
        script = '''
import os, shutil, sys, tempfile
sys.path.insert(0, sys.argv[1])
import runner
os.environ["PLAYWRIGHT_NODEJS_PATH"] = shutil.which("node")
from playwright.sync_api import sync_playwright
def synthetic_capture(_target):
    with tempfile.TemporaryDirectory() as directory, sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=shutil.which("chromium"), headless=True, env={"HOME":directory,"PATH":os.environ["PATH"]})
        runner.register_browser(browser)
        try:
            page = browser.new_page()
            page.set_content("<main>Synthetic cancellation</main>")
            print(runner.ACTIVE_BROWSER_PID, file=sys.stderr, flush=True)
            while True:
                page.wait_for_timeout(100)
        finally:
            browser.close()
runner.capture = synthetic_capture
runner.main()
'''
        for sent, expected in [(signal.SIGTERM, "cancelled"), (signal.SIGALRM, "timeout")]:
            with self.subTest(signal=sent):
                child = subprocess.Popen([sys.executable, "-c", script, str(runner.HERE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
                try:
                    child.stdin.write('{"url":"https://chatgpt.com/share/example123"}')
                    child.stdin.close()
                    self.assertTrue(select.select([child.stderr], [], [], 15)[0], "Capture browser did not start")
                    browser_pid = int(child.stderr.readline().strip())
                    child.send_signal(sent)
                    child.wait(5)
                    self.assertEqual(child.returncode, 0)
                    self.assertEqual(json.loads(child.stdout.read()), runner.failure(expected))
                    self.assertEqual(child.stderr.read(), "")
                    with self.assertRaises(ProcessLookupError):
                        os.kill(browser_pid, 0)
                finally:
                    if child.poll() is None:
                        os.killpg(child.pid, signal.SIGKILL)
                        child.wait()
                    child.stdin.close()
                    child.stdout.close()
                    child.stderr.close()


class ExtractorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ["PLAYWRIGHT_NODEJS_PATH"] = shutil.which("node")
        from playwright.sync_api import sync_playwright

        cls.temporary = tempfile.TemporaryDirectory(prefix="capture-synthetic-")
        cls.playwright = sync_playwright().start()
        env = {
            "HOME": cls.temporary.name, "XDG_CONFIG_HOME": cls.temporary.name + "/config",
            "XDG_CACHE_HOME": cls.temporary.name + "/cache", "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "LANG": "C.UTF-8",
        }
        if os.environ.get("LD_LIBRARY_PATH"):
            env["LD_LIBRARY_PATH"] = os.environ["LD_LIBRARY_PATH"]
        cls.browser = cls.playwright.chromium.launch(
            executable_path=shutil.which("chromium"), headless=True, env=env,
            args=["--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server"],
        )

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        cls.temporary.cleanup()

    def setUp(self):
        self.context = self.browser.new_context(viewport={"width":900,"height":700}, service_workers="block")
        self.context.route("**/*", lambda route: route.abort())
        self.page = self.context.new_page()

    def tearDown(self):
        self.context.close()

    def extract(self, html, **options):
        self.page.set_content(html)
        return self.page.evaluate(runner.extractor_source(), {
            "maxMs": 3000, "maxTurns": 5000, "maxBytes": runner.MAX_BYTES,
            "quietMs": 80, "stepMs": 20, "maxSteps": 200, **options,
        })

    def test_code_and_intentional_duplicate_messages(self):
        code = "def example():\n\treturn '``` fence'  \n"
        result = self.extract('<title>Synthetic</title><main><div data-message-author-role="user">repeat</div><div data-message-author-role="assistant"><p>Answer <code>inline</code></p><pre><code class="language-python">' + code + '</code></pre><button>Copy</button></div><div data-message-author-role="user">repeat</div></main>')
        self.assertEqual(len(result["turns"]), 3)
        self.assertEqual(result["turns"][0]["segments"], result["turns"][2]["segments"])
        segment = result["turns"][1]["segments"][1]
        self.assertEqual(segment, {"type":"code","text":code,"language":"python"})
        self.assertIn("`inline`", result["turns"][1]["segments"][0]["text"])
        self.assertNotIn("Copy", json.dumps(result["turns"]))

    def test_sidebars_and_nested_containers_are_excluded(self):
        result = self.extract('<aside data-message-author-role="user">SIDEBAR</aside><main><aside><div data-message-author-role="user">INNER_SIDEBAR</div></aside><div style="display:none"><div data-message-author-role="user">HIDDEN</div></div><article data-message-author-role="user">Head<article>nested</article></article><article data-message-author-role="assistant">Tail</article></main>')
        self.assertEqual(len(result["turns"]), 2)
        self.assertNotIn("SIDEBAR", json.dumps(result))
        self.assertNotIn("HIDDEN", json.dumps(result))

    def test_virtualized_list_preserves_head_middle_tail(self):
        result = self.extract('''<main><div id="scroll" style="height:180px;overflow-y:auto"><div style="height:1200px;position:relative" id="inner"></div></div></main><script>
        const viewport=document.querySelector('#scroll'),inner=document.querySelector('#inner');
        function render(){const start=Math.min(16,Math.floor(viewport.scrollTop/60));inner.innerHTML='';for(let i=start;i<Math.min(20,start+4);i++){const e=document.createElement('article');e.dataset.index=i;e.style.cssText='position:absolute;top:'+i*60+'px;height:60px';e.textContent='Record '+i;inner.appendChild(e)}}
        viewport.addEventListener('scroll',render);render();</script>''')
        self.assertEqual([turn["id"] for turn in result["turns"]], ["index-" + str(i) for i in range(20)])
        self.assertFalse(result["partial"])

    def test_late_bottom_content_is_observed(self):
        result = self.extract('''<main><div data-message-author-role="user">Head</div></main><script>setTimeout(()=>{const e=document.createElement('div');e.dataset.messageAuthorRole='assistant';e.textContent='Late tail';document.querySelector('main').appendChild(e)},70)</script>''', quietMs=150)
        self.assertEqual(len(result["turns"]), 2)
        self.assertEqual(result["turns"][1]["segments"][0]["text"], "Late tail")

    def test_image_only_turn_has_an_explicit_marker(self):
        result = self.extract('<main><div data-message-author-role="user">Question</div><div data-message-author-role="assistant"><img alt="Synthetic figure"></div></main>')
        self.assertEqual(len(result["turns"]), 2)
        self.assertIn("image_bytes_unavailable", result["warnings"])

    def test_turn_limit_is_partial(self):
        result = self.extract('<main>' + ''.join('<div data-message-author-role="user">Turn ' + str(i) + '</div>' for i in range(6)) + '</main>', maxTurns=3)
        self.assertEqual(len(result["turns"]), 3)
        self.assertTrue(result["partial"])
        self.assertIn("capture_size_or_turn_limit", result["warnings"])

    def test_signin_and_challenge_are_failures(self):
        for text in ['<input type="password">', '<p>Verify you are human</p>', '<p>Sign in to view this conversation</p>']:
            result = self.extract('<main>' + text + '</main>')
            self.assertEqual(result, {"error":"blocked_by_site"})

    def test_fallback_reports_unstructured_content(self):
        result = self.extract('<main><p>Synthetic unstructured conversation</p><pre><code>  code\n</code></pre></main>')
        self.assertTrue(result["partial"])
        self.assertIn("unstructured_page_text", result["warnings"])
        self.assertEqual(result["turns"][0]["segments"][1]["text"], "  code\n")

    def test_empty_page_is_not_a_conversation(self):
        result = self.extract('<main></main>')
        self.assertEqual(result["turns"], [])

    def test_text_budget_is_bounded(self):
        result = self.extract('<main><article data-message-author-role="user">' + 'x' * 100 + '</article></main>', maxBytes=10)
        self.assertEqual(result["turns"], [])
        self.assertTrue(result["partial"])

    def test_resolver_blocks_direct_private_ip_from_page_and_worker(self):
        # No request route is installed here. This checks the resolver boundary beneath CDP.
        self.context.unroute("**/*")
        received = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                received.append(self.path)
                self.send_response(200)
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            self.page.set_content("<main>Synthetic network guard check</main>")
            url = "http://127.0.0.1:" + str(server.server_port) + "/blocked"
            self.assertFalse(self.page.evaluate("url => fetch(url).then(() => true).catch(() => false)", url))
            worker = self.page.evaluate('''url => new Promise(resolve => {
                const script = 'fetch(' + JSON.stringify(url) + ').then(() => postMessage(true)).catch(() => postMessage(false))';
                const worker = new Worker(URL.createObjectURL(new Blob([script], {type: 'text/javascript'})));
                worker.onmessage = event => { resolve(event.data); worker.terminate(); };
                setTimeout(() => { resolve('timeout'); worker.terminate(); }, 1500);
            })''', url)
            self.assertFalse(worker)
            self.assertEqual(received, [])
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
