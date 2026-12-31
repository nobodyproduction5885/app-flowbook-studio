"""Exercise a disposable IndexedDB generation store across two Chromium processes."""
import json
import os
import subprocess
import tempfile
import uuid
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "https://flowbook-test.invalid"


def serve(route):
    url = route.request.url
    if url == ORIGIN + "/":
        return route.fulfill(content_type="text/html", body="<title>Storage test</title>")
    if url.startswith(ORIGIN + "/"):
        file = (ROOT / url[len(ORIGIN) + 1:]).resolve()
        if (file.suffix in {".js", ".mjs"} and file.is_file() and
                any(file.is_relative_to(ROOT / folder) for folder in ["experiments", "web"])):
            return route.fulfill(content_type="text/javascript", body=file.read_text(encoding="utf-8"))
    return route.abort()


def open_page(context, run):
    page = context.new_page()
    page.goto(ORIGIN + "/")
    page.evaluate("""async run => {
        const api = await import('/experiments/generations.mjs');
        const workbook = await import('/web/core/workbook.js');
        const db = await api.openExperiment(run);
        Object.assign(globalThis, {api, workbook, db});
    }""", run)
    return page


def qualify(playwright, profile):
    run = uuid.uuid4().hex
    options = dict(user_data_dir=profile, chromium_sandbox=True, headless=True, service_workers="block")
    if os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"):
        options["executable_path"] = os.environ["PLAYWRIGHT_CHROMIUM_EXECUTABLE"]
    context = playwright.chromium.launch_persistent_context(**options)
    try:
        context.route("**/*", serve)
        primary = open_page(context, run)
        other = open_page(context, run)
        original = primary.evaluate("""async () => {
            const project = await workbook.createSampleProject();
            await api.publish(db, project, 0);
            return workbook.serializeProject(project);
        }""")
        other.evaluate("""async () => { globalThis.stale = await api.read(db); }""")
        updated = primary.evaluate("""async () => {
            const {project, revision} = await api.read(db);
            const count = () => new Promise(resolve => {
                const req = db.transaction('rows').objectStore('rows').count();
                req.onsuccess = () => resolve(req.result);
            });
            const before = await count();
            project.queries[0].table.overlays['["INV-24001"]'] = {overlay_note: 'Keep this note'};
            try {
                await api.publish(db, project, revision, true);
                throw new Error('Interruption did not abort');
            } catch (error) {
                if (error.message !== 'Injected interruption') throw error;
            }
            const after = await api.read(db);
            if (after.revision !== 1 || Object.keys(after.project.queries[0].table.overlays).length)
                throw new Error('Interrupted publication changed the head');
            await api.publish(db, project, revision);
            if (!before || before !== await count()) throw new Error('Row reuse failed');
            return workbook.serializeProject(project);
        }""")
        other.evaluate("""async () => {
            try { await api.publish(db, stale.project, stale.revision); }
            catch (error) { if (error.message === 'Stale revision') return; throw error; }
            throw new Error('Stale editor was accepted');
        }""")
    finally:
        context.close()

    context = playwright.chromium.launch_persistent_context(**options)
    try:
        context.route("**/*", serve)
        page = open_page(context, run)
        page.evaluate("""async ([original, updated]) => {
            const current = await api.read(db);
            const previous = await api.read(db, true);
            if (current.revision !== 2 || workbook.serializeProject(current.project) !== updated ||
                workbook.serializeProject(previous.project) !== original || original === updated)
                throw new Error('Restart failed to preserve exact generations');
            const table = current.project.queries[0].table;
            if (table.overlays['["INV-24001"]'].overlay_note !== 'Keep this note')
                throw new Error('Review missing after restart');
            // Explicit rollback creates a new revision, avoiding a stale-write window.
            await api.publish(db, previous.project, current.revision);
            const rollback = await api.read(db);
            if (rollback.revision !== 3 || workbook.serializeProject(rollback.project) !== original)
                throw new Error('Rollback mismatch');
            await new Promise((resolve, reject) => {
                const tx = db.transaction('state', 'readwrite');
                const state = tx.objectStore('state');
                const request = state.get('head');
                request.onsuccess = () => {
                    const head = request.result;
                    head.current.digest = '0'.repeat(64);
                    state.put(head, 'head');
                };
                tx.oncomplete = resolve;
                tx.onabort = () => reject(tx.error);
            });
            try { await api.read(db); throw new Error('Bad pin accepted'); }
            catch (error) { if (error.message !== 'Manifest pin mismatch') throw error; }
            if (workbook.serializeProject((await api.read(db, true)).project) !== updated)
                throw new Error('Previous generation unavailable');
        }""", [original, updated])
        return page.evaluate("navigator.userAgent")
    finally:
        context.close()


if __name__ == "__main__":
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    with tempfile.TemporaryDirectory(prefix="flowbook-generation-") as profile, sync_playwright() as engine:
        browser = qualify(engine, profile)
    print(json.dumps({"tested_code_sha": sha, "browser": browser, "disposable_storage": "PASS"}))
