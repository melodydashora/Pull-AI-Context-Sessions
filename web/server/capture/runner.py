#!/usr/bin/env python3
"""Public share capture. One JSON request on stdin and one JSON result on stdout."""

import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import sys
import tempfile
import time
from urllib.parse import urlsplit, urlunsplit

MAX_BYTES = 20 * 1024 * 1024
MAX_TURNS = 5000
MAX_SECONDS = 90
MAX_INPUT = 8192
HERE = Path(__file__).resolve().parent
ACTIVE_BROWSER_PID = None
INTERRUPTED = None

# Every name is resolved once and pinned before Chromium starts. Unknown names fail DNS.
PROVIDERS = {
    "chatgpt": {
        "navigation": {"chatgpt.com", "chat.openai.com"},
        "resources": {"chatgpt.com", "chat.openai.com", "cdn.oaistatic.com", "oaistatic.com"},
    },
    "claude": {
        "navigation": {"claude.ai"},
        "resources": {"claude.ai", "static.claude.ai", "a-cdn.claude.ai"},
    },
    "gemini": {
        "navigation": {"gemini.google.com", "g.co"},
        "resources": {"gemini.google.com", "g.co", "www.gstatic.com", "ssl.gstatic.com"},
    },
}
ERRORS = {
    "invalid_request": "Provide one public share URL.",
    "url_not_allowed": "This URL is not a supported public share link.",
    "signed_in_required": "This link requires your own signed-in browser. Import its exported file instead.",
    "dns_blocked": "The share host could not be resolved to a public address.",
    "runner_unavailable": "The capture browser is unavailable on this server.",
    "navigation_failed": "The public share page could not be loaded.",
    "blocked_by_site": "The provider requires sign-in or verification for this page.",
    "no_conversation_found": "No conversation content was found on this page.",
    "too_large": "The captured content exceeds the supported size limit.",
    "timeout": "The capture exceeded its time limit.",
    "cancelled": "The capture was cancelled.",
    "capture_failed": "The capture could not be completed.",
}
NON_PUBLIC = tuple(ipaddress.ip_network(value) for value in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
    "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
    "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
    "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "::/128", "::1/128",
    "64:ff9b::/96", "100::/64", "2001::/23", "2001:db8::/32", "2002::/16",
    "fc00::/7", "fe80::/10", "ff00::/8",
))


class CaptureError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(ERRORS[code])


def failure(code):
    return {"error": {"code": code, "message": ERRORS[code]}}


def validate_url(value):
    if not isinstance(value, str) or len(value) > 2048:
        raise CaptureError("url_not_allowed")
    try:
        parsed = urlsplit(value.strip())
        host = parsed.hostname
        if parsed.scheme != "https" or not host or parsed.username is not None or parsed.password is not None:
            raise ValueError()
        if parsed.port not in (None, 443) or host.endswith(".") or "\\" in value:
            raise ValueError()
        if host == "claude.ai" and parsed.path.startswith("/code/"):
            raise CaptureError("signed_in_required")
        for provider, spec in PROVIDERS.items():
            if host not in spec["navigation"]:
                continue
            prefix = "/gemini/share/" if host == "g.co" else "/share/"
            match = re.fullmatch(re.escape(prefix) + r"([A-Za-z0-9_-]{6,128})/?", parsed.path)
            if match:
                # Public share URLs need no incoming query credentials or tracking parameters.
                clean = urlunsplit(("https", host, parsed.path, "", ""))
                return {"url": clean, "provider": provider, "share_id": match.group(1), "host": host}
    except (ValueError, TypeError):
        pass
    raise CaptureError("url_not_allowed")


def public_address(value):
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return False
    if not address.is_global or address.is_multicast or address.is_reserved:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return public_address(str(address.ipv4_mapped))
    return not any(address.version == network.version and address in network for network in NON_PUBLIC)


def resolve_public(host, resolver=socket.getaddrinfo):
    try:
        answers = resolver(host, 443, type=socket.SOCK_STREAM)
        addresses = {answer[4][0] for answer in answers}
    except (OSError, ValueError):
        raise CaptureError("dns_blocked") from None
    if not addresses or not all(public_address(address) for address in addresses):
        raise CaptureError("dns_blocked")
    # Prefer IPv4 when both are available; never resolve this name a second time in Chromium.
    return sorted(addresses, key=lambda address: (":" in address, address))[0]


def resolver_rules(pinned):
    rules = []
    for host, address in sorted(pinned.items()):
        if not re.fullmatch(r"[a-z0-9.-]+", host) or not public_address(address):
            raise CaptureError("dns_blocked")
        target = "[" + address + "]" if ":" in address else address
        rules.append("MAP " + host + " " + target)
    return ", ".join(rules + ["MAP * ~NOTFOUND"])


def allowed_request(url, pinned):
    try:
        parsed = urlsplit(url)
        return (
            parsed.scheme == "https" and parsed.hostname in pinned
            and parsed.username is None and parsed.password is None
            and parsed.port in (None, 443) and "\\" not in url
        )
    except (ValueError, TypeError):
        return False


def source_candidate(url, target):
    """Accept only exact public share resource paths, never general account API traffic."""
    try:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.hostname not in PROVIDERS[target["provider"]]["navigation"]:
            return False
        if parsed.username is not None or parsed.password is not None or parsed.port not in (None, 443):
            return False
        # Query endpoints and RPC/bootstrap URLs do not establish which conversation they contain.
        if parsed.query or "%" in parsed.path:
            return False
        identifier = re.escape(target["share_id"])
        return re.fullmatch(
            r"/(?:share|api/share|api/shares|backend-api/share)/" + identifier
            + r"(?:/(?:messages|conversation))?/?", parsed.path,
        ) is not None
    except (ValueError, TypeError):
        return False


def safe_source_body(body):
    try:
        value = json.loads(body)
    except (ValueError, RecursionError):
        return False
    if not isinstance(value, (dict, list)):
        return False
    if isinstance(value, dict) and any(key.lower() in {
        "account", "accounts", "organizations", "current_user", "user_settings",
        "auth", "authentication", "bootstrap", "configuration",
    } for key in value):
        return False
    secret_fields = {"access_token", "refresh_token", "id_token", "session_token", "csrf_token", "api_key", "password", "authorization", "cookie", "cookies"}
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            if any(key.lower() in secret_fields for key in item):
                return False
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
    return True


def extractor_source():
    source = (HERE / "extractor.js").read_text().replace("export async function", "async function", 1)
    return "(" + source + "\n)"


def register_browser(browser):
    """Remember the process we own so cancellation does not re-enter Playwright's loop."""
    global ACTIVE_BROWSER_PID
    session = browser.new_browser_cdp_session()
    try:
        processes = session.send("SystemInfo.getProcessInfo")["processInfo"]
        ACTIVE_BROWSER_PID = next(int(process["id"]) for process in processes if process["type"] == "browser")
    finally:
        session.detach()


def interrupt(code):
    global INTERRUPTED
    INTERRUPTED = code
    if ACTIVE_BROWSER_PID is None:
        raise CaptureError(code)
    try:
        group = os.getpgid(ACTIVE_BROWSER_PID)
        if group != os.getpgrp():
            os.killpg(group, signal.SIGKILL)
        else:
            os.kill(ACTIVE_BROWSER_PID, signal.SIGKILL)
    except ProcessLookupError:
        pass


def capture(target):
    global ACTIVE_BROWSER_PID
    # Use the installed Node runtime; some bundled Playwright runtimes need unavailable libraries.
    node = shutil.which("node")
    chromium = shutil.which("chromium") or shutil.which("chromium-browser") or shutil.which("google-chrome")
    if not node or not chromium:
        raise CaptureError("runner_unavailable")
    os.environ["PLAYWRIGHT_NODEJS_PATH"] = node
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        raise CaptureError("runner_unavailable") from None
    pinned = {}
    for host in sorted(PROVIDERS[target["provider"]]["resources"]):
        try:
            pinned[host] = resolve_public(host)
        except CaptureError:
            if host == target["host"]:
                raise
    deadline = time.monotonic() + 75
    records = []
    captured_bytes = 0
    warnings = set()
    stopped = []
    with tempfile.TemporaryDirectory(prefix="sessionvault-capture-") as temporary, sync_playwright() as playwright:
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": temporary,
            "XDG_CONFIG_HOME": temporary + "/config", "XDG_CACHE_HOME": temporary + "/cache",
            "LANG": "C.UTF-8",
        }
        if os.environ.get("LD_LIBRARY_PATH"):
            env["LD_LIBRARY_PATH"] = os.environ["LD_LIBRARY_PATH"]
        browser = playwright.chromium.launch(
            executable_path=chromium, headless=True, env=env,
            args=["--host-resolver-rules=" + resolver_rules(pinned), "--no-proxy-server",
                  "--disable-quic", "--dns-prefetch-disable", "--disable-background-networking",
                  "--disable-features=AsyncDns,UseDnsHttpsSvcbAlpn", "--disable-crash-reporter",
                  "--disable-breakpad", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
        )
        try:
            register_browser(browser)
            context = browser.new_context(
                service_workers="block", accept_downloads=False,
                viewport={"width": 1280, "height": 1200},
            )
            context.route_web_socket("**/*", lambda connection: connection.close())
            page = context.new_page()
            context.on("page", lambda opened: opened.close() if opened != page else None)
            page.on("dialog", lambda dialog: dialog.dismiss())
            page.on("download", lambda download: download.cancel())
            cdp = context.new_cdp_session(page)
            main_frame = cdp.send("Page.getFrameTree")["frameTree"]["frame"]["id"]

            def guard(event):
                request_id = event["requestId"]
                url = event["request"]["url"]
                allowed = allowed_request(url, pinned)
                is_main = event.get("resourceType") == "Document" and event.get("frameId") == main_frame
                if event.get("resourceType") in ("Media", "WebSocket"):
                    allowed = False
                if is_main:
                    try:
                        redirected = validate_url(url)
                        allowed = allowed and redirected["provider"] == target["provider"]
                    except CaptureError as error:
                        stopped.append(error.code)
                        allowed = False
                    if not allowed and not stopped:
                        stopped.append("navigation_failed")
                try:
                    if allowed:
                        cdp.send("Fetch.continueRequest", {"requestId": request_id})
                    else:
                        warnings.add("page_resources_blocked")
                        cdp.send("Fetch.failRequest", {"requestId": request_id, "errorReason": "BlockedByClient"})
                except Exception:
                    pass

            cdp.on("Fetch.requestPaused", guard)
            cdp.send("Fetch.enable", {"patterns": [{"urlPattern": "*"}]})

            def response_finished(response):
                nonlocal captured_bytes
                if not source_candidate(response.url, target) or response.status != 200:
                    return
                if len(records) >= MAX_TURNS:
                    warnings.add("source_record_count_limit")
                    return
                try:
                    if "json" not in response.headers.get("content-type", "").lower():
                        return
                    declared = response.headers.get("content-length", "")
                    if declared.isdigit() and int(declared) > MAX_BYTES - captured_bytes:
                        warnings.add("source_record_size_limit")
                        return
                    data = response.body()
                    if len(data) > MAX_BYTES - captured_bytes:
                        warnings.add("source_record_size_limit")
                        return
                    body = data.decode("utf-8")
                    if safe_source_body(body):
                        records.append({"url": response.url, "body": body})
                        captured_bytes += len(data)
                    else:
                        warnings.add("source_record_not_retained")
                except Exception:
                    warnings.add("source_record_unavailable")

            page.on("response", response_finished)
            try:
                response = page.goto(target["url"], wait_until="domcontentloaded", timeout=25000)
            except Exception:
                raise CaptureError(stopped[0] if stopped else "navigation_failed") from None
            if stopped:
                raise CaptureError(stopped[0])
            if response is None or response.status >= 400:
                raise CaptureError("navigation_failed")
            try:
                page.wait_for_selector("main, [role=main]", timeout=10000)
            except Exception:
                pass
            remaining = int((deadline - time.monotonic()) * 1000)
            if remaining <= 0:
                raise CaptureError("timeout")
            result = page.evaluate(extractor_source(), {
                "maxMs": min(50000, remaining), "maxTurns": MAX_TURNS,
                "maxBytes": MAX_BYTES - captured_bytes, "quietMs": 2000, "stepMs": 200,
                "maxSteps": 600,
            })
            if stopped:
                raise CaptureError(stopped[0])
            final = validate_url(page.url)
            if final["provider"] != target["provider"]:
                raise CaptureError("navigation_failed")
            if result.get("error"):
                raise CaptureError(result["error"])
            if not result.get("turns"):
                raise CaptureError("no_conversation_found")
            warnings.update(result["warnings"])
            warnings.add("tool_details_unverified" if records else "tool_details_unavailable")
            if not records:
                warnings.add("structured_records_unavailable")
            used = captured_bytes + sum(len(segment["text"].encode("utf-8")) for turn in result["turns"] for segment in turn["segments"])
            if used > MAX_BYTES:
                raise CaptureError("too_large")
            return {
                "source_url": final["url"], "title": result["title"], "provider": target["provider"],
                "turns": result["turns"], "source_records": records,
                "partial": result["partial"] or bool(warnings), "warnings": sorted(warnings),
            }
        finally:
            try:
                browser.close()
            finally:
                ACTIVE_BROWSER_PID = None


def read_request():
    raw = sys.stdin.buffer.read(MAX_INPUT + 1)
    if len(raw) > MAX_INPUT:
        raise CaptureError("invalid_request")
    try:
        request = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        raise CaptureError("invalid_request") from None
    if not isinstance(request, dict) or set(request) != {"url"}:
        raise CaptureError("invalid_request")
    return validate_url(request["url"])


def main():
    def expired(_signal, _frame):
        interrupt("timeout")

    def cancelled(_signal, _frame):
        interrupt("cancelled")

    # The caller owns this process group and kills it at its hard deadline. Keep Chromium
    # and the Playwright driver in that group, including when the caller cancels a job.
    signal.signal(signal.SIGALRM, expired)
    signal.signal(signal.SIGTERM, cancelled)
    signal.signal(signal.SIGINT, cancelled)
    signal.alarm(MAX_SECONDS)
    try:
        target = read_request()
        result = capture(target)
    except CaptureError as error:
        result = failure(error.code)
    except Exception:
        result = failure("capture_failed")
    finally:
        signal.alarm(0)
    if INTERRUPTED is not None:
        result = failure(INTERRUPTED)
    encoded = json.dumps(result, ensure_ascii=True, separators=(",", ":"))
    if len(encoded) > MAX_BYTES:
        encoded = json.dumps(failure("too_large"))
    print(encoded)


if __name__ == "__main__":
    main()
