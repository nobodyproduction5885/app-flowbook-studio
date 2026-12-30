"""Browser acceptance runner.

Uses Playwright with a discovered system browser or Playwright-managed Chromium. It injects the real ES-module
application into an about:blank page so restricted CI environments that block
localhost navigation can still exercise the actual UI implementation.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Dict, Iterable, List, Tuple

from playwright.sync_api import Page, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"
SCREENSHOTS = Path(os.environ.get("FLOWBOOK_SCREENSHOT_OUTPUT", str(ROOT / "docs" / "screenshots")))
ENTRIES = [WEB / "app.js", WEB / "reliability-event-scope.js", WEB / "reliability-ui.js"]
IMPORT_PATTERN = re.compile(r"(?:from\s+|import\s*)[\"'](\.[^\"']+)[\"']")


def find_chromium_executable() -> str | None:
    configured = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if configured and Path(configured).is_file():
        return configured
    candidates = [
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
        shutil.which("google-chrome"),
        shutil.which("microsoft-edge"),
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        os.path.join(os.environ.get("PROGRAMFILES", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(os.environ.get("PROGRAMFILES(X86)", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(os.environ.get("PROGRAMFILES", ""), "Google", "Chrome", "Application", "chrome.exe"),
        os.path.join(os.environ.get("PROGRAMFILES(X86)", ""), "Google", "Chrome", "Application", "chrome.exe"),
    ]
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return str(candidate)
    return None


def tested_commit_sha() -> str | None:
    result = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    return result.stdout.strip() if result.returncode == 0 else None


def module_graph(entries: Iterable[Path]) -> Tuple[List[Path], Dict[Path, Tuple[str, List[Tuple[str, Path]]]]]:
    modules: Dict[Path, Tuple[str, List[Tuple[str, Path]]]] = {}
    order: List[Path] = []
    visiting: set[Path] = set()

    def visit(path: Path) -> None:
        path = path.resolve()
        if path in modules:
            return
        if path in visiting:
            raise RuntimeError(f"Circular module import involving {path}")
        visiting.add(path)
        source = path.read_text(encoding="utf-8")
        dependencies: List[Tuple[str, Path]] = []
        for specifier in IMPORT_PATTERN.findall(source):
            dependency = (path.parent / specifier).resolve()
            if not dependency.suffix:
                dependency = dependency.with_suffix(".js")
            dependencies.append((specifier, dependency))
            visit(dependency)
        visiting.remove(path)
        modules[path] = (source, dependencies)
        order.append(path)

    for entry in entries:
        visit(entry)
    return order, modules


def shell_html() -> str:
    html = (WEB / "index.html").read_text(encoding="utf-8")
    html = re.sub(r'<link rel="icon"[^>]*>', "", html)
    html = re.sub(r'<link rel="stylesheet"[^>]*>', "", html)
    html = re.sub(r'<script type="module"[^>]*></script>', "", html)
    css = (WEB / "styles.css").read_text(encoding="utf-8")
    return html.replace("</head>", f"<style>{css}</style></head>")


def load_application(page: Page) -> None:
    order, modules = module_graph(ENTRIES)
    page.set_content(shell_html(), wait_until="load")
    urls: Dict[Path, str] = {}
    for path in order:
        source, dependencies = modules[path]
        replacements = {specifier: urls[dependency] for specifier, dependency in dependencies}
        urls[path] = page.evaluate(
            """({ source, replacements }) => {
              let result = source;
              for (const [specifier, url] of Object.entries(replacements)) {
                result = result.split(`'${specifier}'`).join(`'${url}'`);
                result = result.split(`\"${specifier}\"`).join(`\"${url}\"`);
              }
              return URL.createObjectURL(new Blob([result], { type: 'text/javascript' }));
            }""",
            {"source": source, "replacements": replacements},
        )
    for entry in ENTRIES:
        page.evaluate("url => import(url)", urls[entry.resolve()])
    page.wait_for_selector(".app-shell", timeout=30_000)
    page.wait_for_timeout(700)


def navigate(page: Page, view: str) -> None:
    page.locator(f'[data-action="navigate"][data-view="{view}"]').first.click()
    page.wait_for_timeout(450)


def screenshot(page: Page, name: str) -> None:
    SCREENSHOTS.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(SCREENSHOTS / f"{name}.png"), full_page=True)


def close_active_modal(page: Page) -> None:
    modal = page.locator(".modal-backdrop:visible").last
    cancel = modal.get_by_role("button", name="Cancel", exact=True)
    if cancel.count() == 1:
        cancel.click()
    else:
        close = modal.get_by_role("button", name="Close", exact=True)
        if close.count() != 1:
            raise RuntimeError("The active modal exposes neither one exact Cancel button nor one exact Close button.")
        close.click()
    page.wait_for_selector(".modal-backdrop", state="detached")


def run() -> dict:
    SCREENSHOTS.mkdir(parents=True, exist_ok=True)
    console_errors: list[str] = []
    results: dict = {
        "evidence_version": 2,
        "tested_code_sha": tested_commit_sha(),
    }
    results["tested_code_sha_recorded"] = bool(results["tested_code_sha"])

    with sync_playwright() as playwright:
        executable_path = find_chromium_executable()
        launch_options = {
            "headless": True,
            "chromium_sandbox": True,
        }
        if executable_path:
            launch_options["executable_path"] = executable_path
        browser = playwright.chromium.launch(**launch_options)
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 960}, device_scale_factor=1)
            page.on("console", lambda message: console_errors.append(f"console {message.type}: {message.text}") if message.type == "error" else None)
            page.on("pageerror", lambda exception: console_errors.append(f"pageerror: {exception}"))
            load_application(page)

            screenshot(page, "home")
            results["sample_rows"] = page.locator("text=23 current rows").count() > 0

            navigate(page, "query")
            page.wait_for_selector("#flow-editor")
            results["flow_valid"] = page.locator("text=Valid syntax").count() > 0
            page.locator('[data-action="add-step"]').click()
            page.locator('#step-operation').select_option('limit')
            results["visual_step_template"] = '1000' in page.locator('#step-arguments').input_value()
            close_active_modal(page)
            screenshot(page, "query")

            page.keyboard.press('Control+4')
            page.wait_for_selector('#table-search')
            results["keyboard_navigation"] = page.locator('.nav-button.active').inner_text().strip().startswith('Table')
            navigate(page, "table")
            page.wait_for_selector("#table-search")
            page.locator("#table-search").fill("INV-24001")
            page.wait_for_timeout(450)
            note = page.locator('input[data-overlay-change][data-column-id="overlay_note"]').first
            note.fill("Retain through refresh")
            note.press("Tab")
            page.wait_for_timeout(300)
            results["overlay_edit"] = note.input_value() == "Retain through refresh"
            with tempfile.TemporaryDirectory(prefix='flowbook-downloads-') as download_dir:
                csv_path = Path(download_dir) / 'output.csv'
                with page.expect_download() as csv_download_info:
                    page.locator('[data-action="export-current-csv"]').click()
                csv_download_info.value.save_as(str(csv_path))
                results["csv_export"] = csv_path.exists() and csv_path.stat().st_size > 100

                xlsx_path = Path(download_dir) / 'output.xlsx'
                with page.expect_download() as xlsx_download_info:
                    page.locator('[data-action="export-current-xlsx"]').click()
                xlsx_download_info.value.save_as(str(xlsx_path))
                results["xlsx_export"] = xlsx_path.exists() and xlsx_path.stat().st_size > 500
            screenshot(page, "table-overlay")
            page.locator(".data-grid-wrap").first.evaluate("element => { element.scrollLeft = 0; }")
            page.wait_for_timeout(200)
            screenshot(page, "table")

            navigate(page, "report")
            page.wait_for_selector(".report-canvas")
            results["report_rendered"] = page.locator(".report-canvas").count() == 1
            screenshot(page, "report")

            navigate(page, "sources")
            with page.expect_file_chooser() as xlsx_chooser_info:
                page.locator('[data-action="add-source"]').first.click()
            xlsx_chooser_info.value.set_files(str(ROOT / "examples" / "ap-aging-sample.xlsx"))
            page.wait_for_selector('[data-modal-action="confirm-import"]')
            page.wait_for_function("() => !document.querySelector('[data-modal-action=\"confirm-import\"]')?.disabled")
            results["xlsx_import_preview"] = page.locator("text=24 rows and 9 columns parsed successfully.").count() > 0
            close_active_modal(page)

            page.wait_for_selector('[data-action="add-source-folder"]')
            with page.expect_file_chooser() as folder_chooser_info:
                page.locator('[data-action="add-source-folder"]').first.click()
            folder_chooser_info.value.set_files(str(ROOT / "examples" / "monthly-batch"))
            page.wait_for_selector('[data-modal-action="confirm-import"]')
            page.wait_for_function("() => !document.querySelector('[data-modal-action=\"confirm-import\"]')?.disabled")
            results["batch_import_preview"] = page.locator("text=12 rows and 13 columns parsed successfully.").count() > 0
            results["batch_schema_drift"] = page.locator("text=Schema drift detected and handled").count() > 0
            results["batch_unsupported_file"] = page.locator("text=1 unsupported files skipped").count() > 0
            results["batch_parse_quarantine"] = page.locator("text=1 supported files quarantined after parse failure").count() > 0
            screenshot(page, "batch-import")
            close_active_modal(page)

            with page.expect_file_chooser() as chooser_info:
                page.locator('[data-action="replace-source"]').first.click()
            chooser_info.value.set_files(str(ROOT / "examples" / "ap-aging-v2.csv"))
            page.wait_for_selector('[data-modal-action="confirm-import"]')
            confirm = page.locator('[data-modal-action="confirm-import"]')
            confirm.wait_for(state="visible")
            page.wait_for_function("() => !document.querySelector('[data-modal-action=\"confirm-import\"]')?.disabled")
            confirm.click()
            page.wait_for_selector(".modal-backdrop", state="detached", timeout=30_000)
            page.wait_for_timeout(500)

            navigate(page, "refresh")
            page.wait_for_selector(".refresh-list")
            results["replacement_refresh_success"] = page.locator("text=success").count() > 0
            results["orphan_created"] = page.locator("text=1 records").count() > 0
            results["orphan_value_retained"] = page.locator("text=1 retained value").count() > 0
            screenshot(page, "refresh")

            navigate(page, "exports")
            with tempfile.TemporaryDirectory(prefix='flowbook-project-') as project_dir:
                project_path = Path(project_dir) / 'project.flowbook.json'
                second_project_path = Path(project_dir) / 'project-second.flowbook.json'
                with page.expect_download() as project_download_info:
                    page.locator('[data-action="export-project"]').first.click()
                project_download_info.value.save_as(str(project_path))
                with page.expect_download() as second_project_download_info:
                    page.locator('[data-action="export-project"]').first.click()
                second_project_download_info.value.save_as(str(second_project_path))
                exported_project = json.loads(project_path.read_text(encoding="utf-8"))
                results["project_export"] = project_path.exists() and project_path.stat().st_size > 1000
                results["project_format_v2"] = exported_project.get("kind") == "flowbook-project" and exported_project.get("formatVersion") == 2 and "ui" not in exported_project and "active" not in exported_project
                results["project_export_deterministic"] = project_path.read_bytes() == second_project_path.read_bytes()

                expected_key = '["INV-24001"]'
                expected_note = {"overlay_note": "Retain through refresh"}
                table = exported_project["queries"][0]["table"]
                results["exact_orphan"] = (
                    table["orphans"] == {expected_key: expected_note}
                    and expected_key not in table["overlays"]
                )

            navigate(page, "settings")
            page.wait_for_selector('[data-action="create-backup"]')
            page.locator('[data-action="create-backup"]').click()
            page.wait_for_timeout(350)
            page.locator('[data-action="manage-backups"]').click()
            page.wait_for_selector(".backup-row")
            results["recovery_point_ui"] = page.locator(".backup-row").count() > 0 and page.locator('[data-modal-action="restore-backup"]').count() > 0
            screenshot(page, "settings-recovery")
            page.locator('[data-modal-action="restore-backup"]').first.click()
            page.wait_for_selector(".modal-backdrop", state="detached")
            page.wait_for_timeout(350)
            results["recovery_restore"] = page.locator("text=Recovery point restored").count() > 0

            navigate(page, "sources")
            with page.expect_file_chooser() as original:
                page.locator('[data-action="replace-source"]').first.click()
            original.value.set_files(str(ROOT / "examples" / "ap-aging-v1.csv"))
            page.locator('[data-modal-action="confirm-import"]').click()
            page.wait_for_selector(".modal-backdrop", state="detached")
            navigate(page, "exports")
            with tempfile.TemporaryDirectory(prefix="flowbook-return-") as folder:
                with page.expect_download() as download:
                    page.locator('[data-action="export-project"]').first.click()
                restored_path = Path(folder) / "restored.flowbook.json"
                download.value.save_as(str(restored_path))
                restored = json.loads(restored_path.read_text(encoding="utf-8"))["queries"][0]["table"]
                results["exact_return"] = (
                    restored["overlays"] == {expected_key: expected_note}
                    and not restored["orphans"]
                )

            page.set_viewport_size({"width": 1040, "height": 700})
            navigate(page, "home")
            results["minimum_window_no_horizontal_overflow"] = page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
            page.wait_for_timeout(450)
            screenshot(page, "minimum-window")

            results["console_errors"] = console_errors
            boolean_results = [value for value in results.values() if isinstance(value, bool)]
            results["passed"] = bool(boolean_results) and all(boolean_results) and not console_errors
        finally:
            browser.close()

    (ROOT / "docs" / "browser-acceptance.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    return results


if __name__ == "__main__":
    outcome = run()
    print(json.dumps(outcome, indent=2))
    raise SystemExit(0 if outcome["passed"] else 1)
