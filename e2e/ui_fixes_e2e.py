"""Browser checks for the QA-register UI fixes, at a 360x800 phone viewport, against `npm run preview` (the built app in app/dist).

  python app/e2e/ui_fixes_e2e.py        (after `npm run build`; starts and stops `npm run preview` itself)

Covers what jsdom cannot measure: D-04 (confirm button within two viewport heights), D-16 (44 px targets), plus D-02, D-03, D-05, D-11,
D-12, D-14 and the D-06 console warning in a real Chromium. Desktop Chromium emulating a phone viewport: this is browser evidence,
not a device test. UI strings come from app/src/i18n/{es,en}.json. Result: reports/implementation/ui-fixes-e2e.json. Exit 0 only when
every check passes.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from playwright.sync_api import Page, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
import n4_e2e as base  # noqa: E402  (reuses the preview-server and PPLS-blocking helpers; importing it runs nothing)

ES, EN, ROOT, APP = base.ES, base.EN, base.ROOT, base.APP
RESULT = ROOT / "reports" / "implementation" / "ui-fixes-e2e.json"
VIEWPORT = {"width": 360, "height": 800}
ENUM = re.compile(r"\b(?:PACKAGE|DOCUMENT|EVIDENCE|PENDING_REVIEW|UNAVAILABLE|AMBIGUOUS|STALE_VERSION|HUMAN_REVIEWED)\b")
# Records every status line shown while a download runs, so the phase names and the file counter can be inspected afterwards.
STATUS_RECORDER = """() => { window.__evStatus = []; new MutationObserver(() => { for (const n of document.querySelectorAll('[role=status]'))
  { const t = n.textContent || ''; if (t && window.__evStatus.at(-1) !== t) window.__evStatus.push(t); } })
  .observe(document.body, { childList: true, subtree: true, characterData: true }); }"""


def run_checks(browser: Any) -> list[dict[str, Any]]:
    checks: list[dict[str, Any]] = []

    def check(name: str, ok: bool, detail: Any = None) -> None:
        checks.append({"check": name, "pass": bool(ok), **({"detail": detail} if detail is not None else {})})

    context = browser.new_context(service_workers="block", viewport=VIEWPORT)
    context.route(base.EPA, lambda route: route.abort())
    console: list[str] = []
    page: Page = context.new_page()
    page.on("console", lambda m: console.append(f"{m.type}: {m.text}"[:300]))
    base._start(page)

    # --- home: one search field, language, touch targets
    check("D-03 exactly one text input on the home screen", page.locator("input:not([type=checkbox])").count() == 1 and page.get_by_role("searchbox").count() == 1)
    check("D-03 the second 'manual-reg' field is gone", page.locator("#manual-reg").count() == 0)
    check("D-02 <html lang> is es at start", page.evaluate("() => document.documentElement.lang") == "es")
    sizes = page.evaluate("""() => Object.fromEntries(['.brand', 'button.lang'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [s, [Math.round(r.width), Math.round(r.height)]]; }))""")
    check("D-16 brand link and language button are at least 44 px tall", all(h >= 44 for _, h in sizes.values()), sizes)
    page.get_by_role("button", name=ES["lang.toggle"]).click()
    try:  # the effect that sets <html lang> runs just after the click's render; wait for it, but fail the check if it never happens
        page.wait_for_function("() => document.documentElement.lang === 'en'", timeout=3000)
    except Exception:  # noqa: BLE001
        pass
    check("D-02 <html lang> is en after switching to English", page.evaluate("() => document.documentElement.lang") == "en")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector("form button.primary")
    check("D-14 English is remembered after a reload", page.evaluate("() => document.documentElement.lang") == "en"
          and page.get_by_role("button", name=EN["lang.toggle"]).count() == 1)
    page.get_by_role("button", name=EN["lang.toggle"]).click()  # back to Spanish for the rest

    # --- D-11: a partial brand name finds the product as a brand hit, and nothing is selected
    base._search(page, "FBN")
    hit = page.locator('li[data-match="BRAND"]')
    check("D-11 'FBN' returns the Paraquat product as a BRAND hit", hit.count() == 1 and "87290-35" in hit.inner_text() and base.BRAND in hit.inner_text(), hit.inner_text() if hit.count() else None)
    check("D-11 the search selects and opens nothing", page.evaluate("() => location.hash") in ("", "#/"))

    # --- D-04 / D-05 / D-16 on the product confirmation page
    page.locator("li[data-match]").get_by_role("link").first.click()
    page.get_by_role("heading", name=ES["identity.title"]).wait_for()
    layout = page.evaluate("""() => { const b = [...document.querySelectorAll('button.primary')].find((x) => x.textContent.includes(%s));
      const r = b.getBoundingClientRect(); const back = document.querySelector('a.back').getBoundingClientRect();
      const facts = [...document.querySelectorAll('.facts dt')].map((d) => [d.textContent, Math.round(d.getBoundingClientRect().top + scrollY)]);
      const src = document.querySelector('details[data-source-documents]');
      return { buttonTop: Math.round(r.top + scrollY), viewport: innerHeight, pageHeight: document.documentElement.scrollHeight, backHeight: Math.round(back.height),
               facts, sourcesOpen: src.open, sourcesTop: Math.round(src.getBoundingClientRect().top + scrollY) }; }""" % json.dumps(ES["identity.confirm"]))
    check("D-04 the confirm button is within two viewport heights", layout["buttonTop"] <= 2 * layout["viewport"], layout)
    check("D-04 source documents are collapsed and below the button", layout["sourcesOpen"] is False and layout["sourcesTop"] > layout["buttonTop"])
    restricted = next((top for label, top in layout["facts"] if label == ES["product.restricted"]), None)
    signal = next((top for label, top in layout["facts"] if label == ES["product.signal"]), None)
    check("D-04 restricted-use and signal-word facts stay above the button", restricted is not None and signal is not None
          and restricted < layout["buttonTop"] and signal < layout["buttonTop"], {"restricted": restricted, "signal": signal})
    check("D-16 the back link is at least 44 px tall", layout["backHeight"] >= 44, layout["backHeight"])
    banner = page.locator("[data-awaiting-review]")
    check("D-05 the pending-review banner shows the count from the package data (35)", banner.count() == 1 and banner.get_attribute("data-awaiting-review") == "35"
          and "35" in banner.inner_text(), banner.inner_text() if banner.count() else None)
    page.locator("details[data-source-documents] summary").click()
    check("D-04 the source documents open on demand", page.locator("details[data-source-documents]").evaluate("(d) => d.open") is True
          and page.locator("details[data-source-documents] [data-source-document]").first.is_visible())

    # --- D-12: download progress names its phase in Spanish and counts files
    page.evaluate(STATUS_RECORDER)
    base._confirm(page, 2)
    page.get_by_role("heading", name=re.compile(r"PARAQUAT", re.IGNORECASE)).wait_for(timeout=60000)
    seen = page.evaluate("() => window.__evStatus")
    downloading = [t for t in seen if t.startswith(ES["saved.progress"])]
    check("D-12 a progress line was shown while downloading", len(downloading) > 0, downloading[:3])
    check("D-12 no internal phase name in any progress line", not any(ENUM.search(t) for t in downloading), downloading[:3])
    file_lines = [t for t in downloading if re.search(r"Archivo \d+ de \d+", t)]
    numbers = [int(re.search(r"Archivo (\d+) de", t).group(1)) for t in file_lines]  # type: ignore[union-attr]
    check("D-12 an overall file counter is shown and only grows", len(file_lines) > 0 and numbers == sorted(numbers), {"first": file_lines[:1], "last": file_lines[-1:]})

    # --- D-01: the one verified glyph reads as a bullet; the raw extracted text stays in the source panel; nothing else is replaced
    glyph = page.evaluate("""() => ({ lines: [...document.querySelectorAll('p.en')].map((p) => p.textContent || ''),
      raw: [...document.querySelectorAll('[data-raw-text]')].map((n) => n.textContent || ''), flags: document.querySelectorAll('[data-unmapped-glyph]').length })""")
    check("D-01 no English reading line shows the raw (cid:120) token", len(glyph["lines"]) > 0 and not any("(cid:120)" in line for line in glyph["lines"]))
    check("D-01 a reading line shows the bullet where the glyph was", any("•" in line for line in glyph["lines"]), [line for line in glyph["lines"] if "•" in line][:1])
    check("D-01 the unmodified extracted text, with the raw token, stays available in the statement's source panel",
          len(glyph["raw"]) > 0 and all("(cid:120)" in raw for raw in glyph["raw"]), len(glyph["raw"]))
    check("D-01 no unverified-glyph flag appears (this package contains only the verified id)", glyph["flags"] == 0, glyph["flags"])

    # --- reader: no enum token in the visible text; D-06 console warning
    text = page.evaluate("() => { const c = document.body.cloneNode(true); c.querySelectorAll('pre').forEach((n) => n.remove()); return c.innerText; }")
    check("D-12 no all-caps status token in the reader's visible text", not ENUM.search(text), ENUM.findall(text)[:5])
    check("D-06 no frame-ancestors console message from the meta CSP", not any("frame-ancestors" in line for line in console),
          [line for line in console if "frame-ancestors" in line][:2])
    check("no console errors in the whole run", not any(line.startswith("error:") for line in console), [line for line in console if line.startswith("error:")][:3])
    context.close()
    return checks


def main() -> int:
    if not (base.DIST / "index.html").is_file():
        sys.stderr.write("app/dist is missing; run npm run build first\n")
        return 2
    stale = base.dist_is_stale()
    if stale is not None:
        sys.stderr.write(stale + "\n")
        return 2
    if base._port_open():
        sys.stderr.write(f"port {base.PORT} is already in use; stop the other server first\n")
        return 2
    result: dict[str, Any] = {"schemaVersion": "1.0.0", "kind": "Desktop Chromium with a 360x800 viewport against `npm run preview`; not a device test.",
                              "baseUrl": base.BASE, "checks": []}
    preview = subprocess.Popen(f"npm run preview -- --port {base.PORT} --strictPort", cwd=APP, shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        deadline = time.monotonic() + 60
        while not base._port_open():
            if preview.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("npm run preview did not start")
            time.sleep(0.5)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=str(base.CHROME) if base.CHROME.exists() else None, headless=True)
            result["browser"] = f"Chromium {browser.version}"
            result["checks"] = run_checks(browser)
            browser.close()
    except Exception as error:  # noqa: BLE001
        result["error"] = repr(error)[:600]
    finally:
        subprocess.run(["taskkill", "/PID", str(preview.pid), "/T", "/F"], capture_output=True, check=False)
        preview.wait(timeout=30)
    failed = [c["check"] for c in result["checks"] if not c["pass"]]
    result.update({"status": "PASS" if result["checks"] and not failed and "error" not in result else "FAIL", "failedChecks": failed})
    RESULT.parent.mkdir(parents=True, exist_ok=True)
    RESULT.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    sys.stdout.write(json.dumps({"status": result["status"], "checks": len(result["checks"]), "failedChecks": failed, "error": result.get("error"),
                                 "result": RESULT.relative_to(ROOT).as_posix()}, ensure_ascii=False) + "\n")
    return 0 if result["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
