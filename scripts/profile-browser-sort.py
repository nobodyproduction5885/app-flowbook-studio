"""Run the same comparator profile in disposable, headless Chromium.

Uses the repository's existing browser-acceptance Playwright environment. No
browser/dependency installation is performed. Node prepares the accepted AP
fixture through its real CSV and pre-sort Flow path; only sort keys and stable
identities cross into Chromium, outside the timed section.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


class ProfileHandler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript"}

    def do_GET(self):
        if self.path == "/":
            body = b"<!doctype html><title>Flowbook comparator profile</title><p>Isolated sort profile</p>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(body)
        elif self.path.startswith("/web/") or self.path == "/scripts/sort-profile-core.mjs":
            super().do_GET()
        else:
            self.send_error(404)

    def log_message(self, *_args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rows", default="10000,100000,250000")
    parser.add_argument("--iterations", type=int, default=3)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    counts = [int(value) for value in args.rows.split(",")]
    if not counts or min(counts) < 1 or args.iterations < 1:
        parser.error("row counts and iterations must be positive")
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(ProfileHandler, directory=str(ROOT)))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                page = browser.new_page()
                errors = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(f"http://127.0.0.1:{server.server_port}/")
                equivalence = page.evaluate("""async () => {
                  const { checkComparatorEquivalence } = await import('/scripts/sort-profile-core.mjs');
                  return checkComparatorEquivalence();
                }""")
                if not equivalence["passed"]:
                    raise RuntimeError(f"Comparator equivalence failed: {equivalence}")
                scales = []
                for count in counts:
                    fixture = json.loads(subprocess.check_output([
                        "node", "--input-type=module", "-e", """
                          import { prepareSortInput } from './scripts/profile-browser-sort.mjs';
                          const { rows, column } = prepareSortInput(Number(process.argv[1]));
                          process.stdout.write(JSON.stringify({ column, rows: rows.map((row) => ({
                            id: row.invoice_id, [column]: row[column]
                          })) }));
                        """, str(count),
                    ], cwd=ROOT, text=True, encoding="utf-8"))
                    result = page.evaluate("""async ({ fixture, iterations }) => {
                      const { profileSortRows } = await import('/scripts/sort-profile-core.mjs');
                      return profileSortRows(fixture.rows, { column: fixture.column, iterations });
                    }""", {"fixture": fixture, "iterations": args.iterations})
                    scales.append({"inputRows": count, **result})
                    print(f"Profiled {count} input rows in Chromium", flush=True)
                if errors:
                    raise RuntimeError(f"Browser errors: {errors}")
                result = {
                    "profileVersion": 1,
                    "testedCodeSha": sha,
                    "runtime": {"browser": browser.version, "userAgent": page.evaluate("navigator.userAgent")},
                    "method": "Disposable headless Playwright Chromium; Browser plugin not available. Same accepted AP pre-sort keys and input order as Node; rows projected to identity and sort key outside timing. Sort-only clock excludes preparation, transport, array copy, collator construction, warmup and equality checks. Counts included equally; alternating execution order; repeated initial-refresh input.",
                    "equivalence": equivalence, "scales": scales, "pageErrors": errors,
                }
                Path(args.output).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


if __name__ == "__main__":
    main()
