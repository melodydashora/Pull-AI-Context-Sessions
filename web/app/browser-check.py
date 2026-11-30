"""Real Chromium regression checks. Requires the workspace dependencies, Python Playwright and Chromium."""
from pathlib import Path
import json
import os
import selectors
import shutil
import subprocess
import tempfile
import time

os.environ["PLAYWRIGHT_NODEJS_PATH"] = shutil.which("node") or "node"
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parent.parent
KEY = "synthetic-browser-capture-key-00000000000000"
CODE = "def task():\n\treturn '``` nested fence'  \n"
MAPPING = {
    "head": {"id": "head", "parent": None, "message": {"id": "m-head", "author": {"role": "user"}, "content": {"parts": ["intentional repeat"]}}},
    "code": {"id": "code", "parent": "head", "message": {"id": "m-code", "author": {"role": "assistant"}, "recipient": "python", "content": {"content_type": "code", "text": CODE, "language": "python"}, "metadata": {"task_id": "task-1", "parent_task_id": "parent-1", "status": "running"}}},
    "result": {"id": "result", "parent": "code", "message": {"id": "m-result", "author": {"role": "tool", "name": "python"}, "content": {"parts": [{"task_id": "task-1", "status": "completed", "output": "synthetic output"}]}}},
    "tail": {"id": "tail", "parent": "result", "message": {"id": "m-tail", "author": {"role": "user"}, "content": {"parts": ["intentional repeat"]}}},
}


def source(title):
    return json.dumps({"title": title, "current_node": "tail", "mapping": MAPPING}).encode()


def open_local_vault(page):
    page.get_by_role("button", name="Open legacy local view", exact=True).click()


def open_import(page):
    if page.get_by_role("dialog").is_visible():
        return
    page.get_by_role("button", name="Import", exact=True).first.click()


def select_file(page, data, name="conversations.json"):
    page.locator('input[type="file"]').set_input_files({"name": name, "mimeType": "application/json", "buffer": data})


def finish_file(page):
    expect(page.locator(".status--success")).to_be_visible()
    page.get_by_role("button", name="Done", exact=True).click()


def backup(page):
    with page.expect_download() as event:
        page.get_by_role("button", name="Export vault", exact=True).click()
    return Path(event.value.path()).read_bytes()


def check_continuity(browser, origin):
    context = browser.new_context(accept_downloads=True, viewport={"width": 1180, "height": 800})
    page = context.new_page()
    page.goto(origin)
    open_local_vault(page)
    expect(page.get_by_role("link", name="Continuity Table")).to_have_count(0)
    page.goto(origin + "/continuity")
    open_local_vault(page)
    table = page.get_by_role("table", name="Saved handoffs across sessions")
    expect(table).to_be_visible()
    table.get_by_role("button", name="Import session").click()
    mapping = {}
    for index in range(50):
        key = "turn-" + str(index)
        mapping[key] = {"id": key, "parent": "turn-" + str(index - 1) if index else None,
                        "message": {"id": key, "author": {"role": "user" if index % 2 == 0 else "assistant"},
                                    "content": {"parts": ["Synthetic message " + str(index + 1)]}}}
    select_file(page, json.dumps({"title": "Release checklist", "current_node": "turn-49", "mapping": mapping}).encode())
    finish_file(page)
    page.get_by_role("button", name="Add handoff").click()
    page.get_by_label("Source turn").select_option(index=46)
    page.get_by_label("Decision or open work").fill("Keep the existing file format.")
    page.get_by_label("Next step", exact=True).fill("Compare the restored record.")
    page.get_by_role("button", name="Save handoff").click()
    row = table.get_by_role("row").filter(has_text="Keep the existing file format.")
    expect(row).to_be_visible()
    source_link = row.get_by_role("link", name="Turn 46")
    source_url = source_link.get_attribute("href")
    source_link.click()
    target = page.locator(".bubble").filter(has_text="Synthetic message 46")
    expect(target).to_be_focused()
    expect(target).to_be_in_viewport()
    page.go_back()
    expect(row).to_be_visible()
    row.get_by_role("button", name="Edit handoff", exact=False).click()
    page.get_by_label("Next step", exact=True).fill("Verify the recovered attachment.")
    page.evaluate("""() => {
        const original = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
            if (this.name === 'sessions') {
                IDBObjectStore.prototype.put = original;
                throw new DOMException('synthetic quota', 'QuotaExceededError');
            }
            return original.apply(this, args);
        };
    }""")
    page.get_by_role("button", name="Save handoff").click()
    expect(page.get_by_role("form", name="Edit handoff").get_by_role("alert")).to_be_visible()
    expect(page.get_by_label("Next step", exact=True)).to_have_value("Verify the recovered attachment.")
    page.get_by_role("button", name="Save handoff").click()
    expect(row).to_contain_text("Verify the recovered attachment.")
    page.reload()
    open_local_vault(page)
    expect(row).to_contain_text("Verify the recovered attachment.")
    archive = backup(page)
    context.close()

    mobile = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
    restored = mobile.new_page()
    restored.goto(origin)
    open_local_vault(restored)
    open_import(restored)
    select_file(restored, archive, "continuity-backup.json")
    finish_file(restored)
    restored.goto(origin + "/continuity")
    open_local_vault(restored)
    recovered = restored.get_by_role("row").filter(has_text="Keep the existing file format.")
    expect(recovered).to_contain_text("Verify the recovered attachment.")
    assert restored.evaluate("document.documentElement.scrollWidth <= innerWidth")
    add = restored.get_by_role("button", name="Add handoff").bounding_box()
    assert add and 0 <= add["x"] and add["x"] + add["width"] <= 390
    expect(recovered.get_by_role("link", name="Turn 46")).to_have_attribute("href", source_url)
    recovered.get_by_role("link", name="Turn 46").click()
    expect(restored.locator(".bubble").filter(has_text="Synthetic message 46")).to_be_in_viewport()
    restored.reload()
    open_local_vault(restored)
    expect(restored.locator(".bubble").filter(has_text="Synthetic message 46")).to_be_focused()
    mobile.close()


def main():
    passed = []
    def check(name):
        passed.append(name)
        print("PASS", name, flush=True)

    with tempfile.TemporaryDirectory(prefix="sessionvault-browser-") as folder:
        private = Path(folder)
        dist = private / "dist"
        subprocess.run([str(ROOT / "node_modules/.bin/vite"), "build", "--outDir", str(dist)], cwd=ROOT / "app", check=True)
        server_code = """
          import { createApp } from './server/src/app.ts';
          import { createCaptureService } from './server/src/capture.ts';
          import { readFileSync } from 'node:fs';
          const input = JSON.parse(readFileSync(0, 'utf8'));
          const capture = createCaptureService({key: input.key, directory: input.directory,
            runner: {run: async (url) => ({source_url:url,title:'Captured synthetic task',provider:'chatgpt',
              turns:[{id:'task',role:'assistant',segments:[{type:'code',text:input.code,language:'python'}]}],
              source_records:[{url,body:JSON.stringify({task_id:'task-1',parent_task_id:'parent-1',status:'completed',output:'synthetic output'})}],
              partial:false,warnings:[]})}});
          const server=createApp({staticDir:input.dist,version:'test',build:'browser-check',capture});
          server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
          process.on('SIGTERM',()=>{server.close();server.closeAllConnections();});
        """
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": folder, "LANG": "C.UTF-8"}
        server = subprocess.Popen([shutil.which("node"), "--input-type=module", "-e", server_code], cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        server.stdin.write(json.dumps({"key": KEY, "directory": str(private/"jobs"), "code": CODE, "dist": str(dist)}))
        server.stdin.close()
        selector = selectors.DefaultSelector()
        selector.register(server.stdout, selectors.EVENT_READ)
        if not selector.select(15):
            server.kill()
            raise RuntimeError("Test server did not start")
        port = server.stdout.readline().strip()
        selector.close()
        if not port.isdigit():
            raise RuntimeError(server.stderr.read())
        origin = "http://127.0.0.1:" + port
        errors = []
        try:
            with sync_playwright() as p:
                browser_env = {**env, "XDG_CONFIG_HOME": str(private/"config"), "XDG_CACHE_HOME": str(private/"cache")}
                options = {"executable_path": shutil.which("chromium"), "headless": True, "env": browser_env, "args": ["--disable-breakpad", "--disable-crash-reporter"], "accept_downloads": True}
                def launch():
                    context = p.chromium.launch_persistent_context(str(private/"profile"), **options)
                    context.grant_permissions(["clipboard-read", "clipboard-write"], origin=origin)
                    context.on("page", lambda page: page.on("pageerror", lambda error: errors.append(str(error))))
                    return context

                context = launch()
                page = context.new_page()
                page.goto(origin)
                open_local_vault(page)
                open_import(page)
                select_file(page, source("Preserved task"))
                page.get_by_role("button", name="Open", exact=True).click()
                expect(page.locator(".bubble")).to_have_count(4)
                page.locator(".bubble").nth(1).get_by_role("button", name="Copy code", exact=True).first.click()
                assert page.evaluate("navigator.clipboard.readText()") == CODE
                page.reload()
                open_local_vault(page)
                expect(page.locator(".bubble")).to_have_count(4)
                check("Import commits before success; reload restores records and exact code")

                before_restart = json.loads(backup(page))
                context.close()
                context = launch()
                page = context.new_page()
                page.goto(origin)
                open_local_vault(page)
                expect(page.locator("a.row")).to_have_count(1)
                assert json.loads(backup(page))["sessions"] == before_restart["sessions"]
                check("Closing and reopening the browser preserves every exported session field")

                # Hold the store lock while both tabs start imports, then let both commit.
                other = context.new_page()
                other.goto(origin)
                open_local_vault(other)
                for tab in [page, other]:
                    open_import(tab)
                page.evaluate("""async () => {
                    const db = await new Promise((resolve,reject)=>{const r=indexedDB.open('sessionvault-local',1);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
                    window.releaseVaultLock=false;
                    const tx=db.transaction(['projects','sessions','blobs','meta'],'readwrite');
                    const spin=()=>{const r=tx.objectStore('meta').get('revision');r.onsuccess=()=>{if(!window.releaseVaultLock)spin()}};
                    spin();tx.oncomplete=()=>db.close();
                }""")
                select_file(page, source("Concurrent one"))
                select_file(other, source("Concurrent two"))
                page.evaluate("window.releaseVaultLock=true")
                finish_file(page)
                finish_file(other)
                expect(page.locator("a.row")).to_have_count(3)
                expect(other.locator("a.row")).to_have_count(3)
                check("Concurrent tabs serialize imports and both refresh without overwriting each other")

                # Force a real transaction failure at the object store write boundary.
                page.evaluate("""() => {
                    window.failVaultSave=true;
                    const put=IDBObjectStore.prototype.put;
                    IDBObjectStore.prototype.put=function(...args){if(window.failVaultSave&&this.name==='sessions')throw new DOMException('synthetic quota','QuotaExceededError');return put.apply(this,args)};
                }""")
                open_import(page)
                unsaved = source("Quota recovery")
                select_file(page, unsaved)
                expect(page.locator(".status--error")).to_be_visible()
                with page.expect_download() as event:
                    page.get_by_role("dialog").get_by_role("button", name="Download unsaved input").click()
                assert Path(event.value.path()).read_bytes() == unsaved
                assert len(json.loads(backup(other))["sessions"]) == 3
                page.evaluate("window.failVaultSave=false")
                page.get_by_role("button", name="Retry remaining files").click()
                finish_file(page)
                expect(page.locator("a.row")).to_have_count(4)
                check("Quota failure rolls back, offers exact input download, and retries once")

                exported = backup(page)
                restored = p.chromium.launch(**{key: value for key, value in options.items() if key != "accept_downloads"})
                clean = restored.new_context(accept_downloads=True)
                restored_page = clean.new_page()
                restored_page.goto(origin)
                open_local_vault(restored_page)
                open_import(restored_page)
                select_file(restored_page, exported, "backup.json")
                finish_file(restored_page)
                restored_page.reload()
                open_local_vault(restored_page)
                assert json.loads(backup(restored_page))["sessions"] == json.loads(exported)["sessions"]
                check("Whole-vault download restores exact records, IDs, code and metadata into an empty browser")
                check_continuity(restored, origin)
                check("Desktop and mobile continuity handoffs support import, exact-turn navigation, edits, reload and backup restoration")
                restored.close()

                # Exercise Capture -> save failure -> repeated fetch -> retry -> server ack.
                open_import(page)
                page.get_by_label("Link", exact=True).fill("https://chatgpt.com/share/synthetic-capture")
                page.get_by_label("Capture access key").fill(KEY)
                page.evaluate("window.failVaultSave=true")
                page.get_by_role("button", name="Capture session", exact=True).click()
                expect(page.get_by_role("button", name="Save captured session", exact=True)).to_be_visible(timeout=15000)
                ids = page.evaluate("Object.keys(localStorage).filter(k=>k.startsWith('sessionvault-capture-job-')).map(k=>JSON.parse(localStorage.getItem(k)).id)")
                assert len(ids) == 1
                job_id = ids[0]
                def fetch_job():
                    return context.request.get(origin+"/api/captures/"+job_id, headers={"Authorization": "Bearer "+KEY}).json()
                first = fetch_job()
                assert first["status"] == "ready" and first["document"] == fetch_job()["document"]
                with page.expect_download() as event:
                    page.get_by_role("button", name="Download capture", exact=True).click()
                assert Path(event.value.path()).read_text() == first["document"]
                page.reload()
                open_local_vault(page)
                open_import(page)
                page.get_by_role("button", name="Resume capture").click()
                expect(page.get_by_role("button", name="Open captured session")).to_be_visible(timeout=15000)
                for _ in range(50):
                    if fetch_job()["status"] == "saved":
                        break
                    time.sleep(0.1)
                assert fetch_job()["status"] == "saved" and "document" not in fetch_job()
                page.get_by_role("button", name="Open captured session").click()
                expect(page.locator(".session-header__title")).to_have_text("Captured synthetic task")
                page.reload()
                open_local_vault(page)
                expect(page.locator(".session-header__title")).to_have_text("Captured synthetic task")
                check("Capture survives failed save and reload, replays the result, then acknowledges only after commit")
                assert not errors, errors
                context.close()
        finally:
            server.terminate()
            try: server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
    print(json.dumps({"passed": len(passed), "checks": passed}), flush=True)


if __name__ == "__main__":
    main()
