"""N5 check: does the "Open main label extract (pages 1–40)" action open and render the PDF in a real Chrome tab?

  python app/e2e/pdf_viewer_check.py [--headed]     (after `npm run build`; starts and stops `npm run preview` on port 4173)

Unlike n4_e2e.py, window.open is NOT intercepted: the app's own action opens the saved extract (a blob: URL from IndexedDB) and
Chrome's built-in viewer must render it. Requests to *.epa.gov are blocked. Writes reports/implementation/n5-pdf-viewer-check.json
and, only if a viewer tab opened, a screenshot of it. Desktop Chrome evidence only; not a phone test.
"""

from __future__ import annotations

import hashlib
import json
import re
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "app"
CHROME = Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe")
PORT = 4173
BASE = f"http://127.0.0.1:{PORT}/"
EPA = re.compile(r"^https?://([a-z0-9-]+\.)*epa\.gov(:\d+)?(/|$)", re.IGNORECASE)
ES = json.loads((APP / "src" / "i18n" / "es.json").read_text(encoding="utf-8"))
RESULT = ROOT / "reports" / "implementation" / "n5-pdf-viewer-check.json"
SHOT = ROOT / "docs" / "submission" / "screens" / "n5-pdf-viewer-derived-extract.png"


def _port_open() -> bool:
    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", PORT)) == 0


def _ink(path: Path) -> dict[str, Any]:
    """How much of the screenshot is not plain background: a blank or error tab is nearly one colour."""
    image = Image.open(path).convert("L")
    pixels = list(image.getdata())
    dark = sum(1 for v in pixels if v < 200)
    return {"size": list(image.size), "distinctGreyLevels": len(set(pixels)), "darkPixelShare": round(dark / len(pixels), 4)}


def run(headed: bool) -> dict[str, Any]:
    index = json.loads((APP / "public" / "data" / "index.json").read_text(encoding="utf-8"))
    para = next(p for p in index["products"] if p["productId"] == "87290-35")
    expected_sha = para["labels"][0]["documentSha256"]
    result: dict[str, Any] = {"schemaVersion": "1.0.0", "mode": "headed" if headed else "headless", "epaBlocked": [], "downloads": [],
                              "consoleErrors": [], "expectedDocumentSha256": expected_sha}
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=str(CHROME) if CHROME.exists() else None, headless=not headed)
        result["browser"] = f"{'Chrome' if CHROME.exists() else 'Chromium'} {browser.version}"
        context = browser.new_context(service_workers="allow", viewport={"width": 412, "height": 915}, accept_downloads=True)
        context.route(EPA, lambda route: (result["epaBlocked"].append(route.request.url), route.abort()))
        context.on("page", lambda p: (p.on("console", lambda m: result["consoleErrors"].append(m.text[:300]) if m.type == "error" else None),
                                      p.on("download", lambda d: result["downloads"].append(d.suggested_filename))))
        page = context.new_page()
        page.set_default_timeout(30_000)
        page.goto(BASE, wait_until="domcontentloaded")
        page.get_by_role("button", name=ES["limitations.accept"]).click()
        page.wait_for_function("() => { const b = document.querySelector('form button.primary'); return b !== null && !b.disabled; }")
        page.get_by_role("searchbox").fill("FBN Paraquat 3 SL")
        page.get_by_role("button", name=ES["search.button"]).click()
        page.locator("li[data-match]").get_by_role("link", name=para["name"]).click()
        page.get_by_role("heading", name=ES["identity.title"]).wait_for()
        page.get_by_role("checkbox").nth(0).check()
        page.get_by_role("checkbox").nth(1).check()
        page.get_by_role("button", name=ES["identity.confirm"]).click()
        button = page.get_by_role("button", name=ES["reader.derived"].replace("{range}", "1–40"))
        button.wait_for(timeout=60_000)
        try:
            with context.expect_page(timeout=15_000) as opened:
                button.click()
            tab = opened.value
        except Exception as error:  # noqa: BLE001 - recorded: no tab opened
            result.update({"tabOpened": False, "error": repr(error)[:300]})
            browser.close()
            return result
        tab.wait_for_load_state("load", timeout=30_000)
        time.sleep(4)  # give the built-in viewer time to paint
        info = tab.evaluate("""() => ({ scheme: location.protocol, contentType: document.contentType,
          embed: (() => { const e = document.querySelector('embed'); return e ? { type: e.type } : null; })() })""")
        SHOT.parent.mkdir(parents=True, exist_ok=True)
        tab.screenshot(path=str(SHOT))
        data = SHOT.read_bytes()
        result.update({"tabOpened": True, "tab": info, "screenshot": {"path": SHOT.relative_to(ROOT).as_posix(), "bytes": len(data),
                       "sha256": hashlib.sha256(data).hexdigest(), **_ink(SHOT)}})
        browser.close()
    return result


def main() -> int:
    headed = "--headed" in sys.argv
    if not (APP / "dist" / "index.html").is_file():
        sys.stderr.write("app/dist is missing; run npm run build first\n")
        return 2
    if _port_open():
        sys.stderr.write(f"port {PORT} is already in use\n")
        return 2
    log = (ROOT / "reports" / "implementation" / "n5-pdf-viewer-preview.log").open("w", encoding="utf-8")
    preview = subprocess.Popen(f"npm run preview -- --port {PORT} --strictPort", cwd=APP, shell=True, stdout=log, stderr=subprocess.STDOUT)
    try:
        deadline = time.monotonic() + 60
        while not _port_open():
            if preview.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("npm run preview did not start")
            time.sleep(0.5)
        result = run(headed)
    finally:
        subprocess.run(["taskkill", "/PID", str(preview.pid), "/T", "/F"], capture_output=True, check=False)
        preview.wait(timeout=30)
        log.close()
    rendered = (result.get("tabOpened") is True and result["tab"]["scheme"] == "blob:" and result["tab"]["contentType"] == "application/pdf"
                and not result["downloads"] and result["screenshot"]["darkPixelShare"] > 0.01 and result["screenshot"]["distinctGreyLevels"] > 16)
    result["status"] = "RENDERED_PENDING_VISUAL_CONFIRMATION" if rendered else "NOT_RENDERED"
    RESULT.parent.mkdir(parents=True, exist_ok=True)
    RESULT.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    sys.stdout.write(json.dumps({k: result.get(k) for k in ("status", "mode", "browser", "tabOpened", "tab", "downloads", "consoleErrors", "epaBlocked",
                                                            "screenshot")}, ensure_ascii=False) + "\n")
    return 0 if rendered else 1


if __name__ == "__main__":
    raise SystemExit(main())
