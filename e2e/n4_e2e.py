"""N4 browser E2E: scenarios A-F against `npm run preview` (the built app in app/dist), in desktop Chromium.

  python app/e2e/n4_e2e.py        (after `npm run build`; starts and stops `npm run preview` itself)

All requests to *.epa.gov are blocked and recorded. Offline is Chromium's emulated offline mode on this desktop machine: this is
browser evidence, not GATE-002 device evidence. UI strings are read from app/src/i18n/{es,en}.json (nothing is typed here), and
expected hashes are read from the published catalog. Screenshots are written to docs/submission/screens/ and the result to
reports/implementation/n4-browser-e2e.json. Exit code 0 only when every check passes.
"""

from __future__ import annotations

import hashlib
import json
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from playwright.sync_api import BrowserContext, Page, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "app"
PUBLIC = APP / "public" / "data"
DIST = APP / "dist"
SCREENS = ROOT / "docs" / "submission" / "screens"
RESULT = ROOT / "reports" / "implementation" / "n4-browser-e2e.json"
PREVIEW_LOG = ROOT / "reports" / "implementation" / "n4-preview.log"
CHROME = Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe")
PORT = 4173
BASE = f"http://127.0.0.1:{PORT}/"
EPA = re.compile(r"^https?://([a-z0-9-]+\.)*epa\.gov(:\d+)?(/|$)", re.IGNORECASE)
ES = json.loads((APP / "src" / "i18n" / "es.json").read_text(encoding="utf-8"))
EN = json.loads((APP / "src" / "i18n" / "en.json").read_text(encoding="utf-8"))
PARAQUAT_ID = "087290-00035-20220824"
BRAND = "FBN Paraquat 3 SL"

# window.open is recorded instead of opening a tab, and every Blob given to URL.createObjectURL is kept, so the opened document and
# the displayed crop can be hashed in headless Chromium. The app's CSP (connect-src 'self') forbids fetch() of blob: URLs and is
# left unchanged.
OPEN_HOOK = """window.__evOpened = []; window.__evBlobs = new Map();
const __evCreate = URL.createObjectURL.bind(URL);
URL.createObjectURL = (blob) => { const url = __evCreate(blob); window.__evBlobs.set(url, blob); return url; };
window.open = (url) => { window.__evOpened.push(String(url)); return null; };"""
HEX = "async (blob) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('')"
IDB_SUMMARY = """async () => {
  const hex = %s;
  const db = await new Promise((res, rej) => { const r = indexedDB.open('etiqueta-viva'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const names = [...db.objectStoreNames];
  const all = (name) => names.includes(name) ? new Promise((res, rej) => { const r = db.transaction(name).objectStore(name).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }) : Promise.resolve([]);
  const out = { stores: names, packages: (await all('packages')).map((p) => ({ key: p.key, contentHash: p.contentHash })), documents: [], evidence: [],
    catalog: (await all('catalog')).length };
  for (const d of await all('documents')) out.documents.push({ key: d.key, recorded: d.sha256, actual: await hex(d.blob), bytes: d.blob.size, head: await d.blob.slice(0, 5).text() });
  for (const e of await all('evidence')) out.evidence.push({ path: e.path, recorded: e.sha256, actual: await hex(e.blob), bytes: e.blob.size });
  db.close();
  return out;
}""" % HEX
LAST_OPENED = """async () => { const hex = %s; const url = window.__evOpened.at(-1); if (url === undefined) return null;
  const blob = window.__evBlobs.get(url); if (blob === undefined) return { url: url.slice(0, 5), blob: false };
  return { url: url.slice(0, 5), count: window.__evOpened.length, sha256: await hex(blob), bytes: blob.size, head: await blob.slice(0, 5).text() }; }""" % HEX
IMG_SHA = """async (img) => { const hex = %s; const blob = window.__evBlobs.get(img.src);
  return { src: img.src.slice(0, 5), sha256: blob === undefined ? null : await hex(blob), rendered: img.complete && img.naturalWidth > 0 }; }""" % HEX


class Run:
    def __init__(self) -> None:
        self.result: dict[str, Any] = {
            "schemaVersion": "1.0.0", "kind": "Desktop Chromium E2E against `npm run preview` (app/dist). Offline is emulated by Chromium "
            "on this desktop; this is not GATE-002 device evidence.", "baseUrl": BASE, "scenarios": {}, "screenshots": [], "epaBlocked": [],
            "consoleErrors": {}, "status": "RUNNING"}
        self.scenario = ""

    def check(self, name: str, ok: bool, detail: Any = None) -> bool:
        self.result["scenarios"].setdefault(self.scenario, {"checks": [], "status": "PASS"})
        entry: dict[str, Any] = {"check": name, "pass": bool(ok)}
        if detail is not None:
            entry["detail"] = detail
        self.result["scenarios"][self.scenario]["checks"].append(entry)
        if not ok:
            self.result["scenarios"][self.scenario]["status"] = "FAIL"
        return bool(ok)

    def fail(self, error: BaseException) -> None:
        self.result["scenarios"].setdefault(self.scenario, {"checks": [], "status": "FAIL"})
        self.result["scenarios"][self.scenario]["status"] = "FAIL"
        self.result["scenarios"][self.scenario]["error"] = repr(error)[:600]

    def shot(self, page: Page, name: str, *, full: bool = False) -> None:
        SCREENS.mkdir(parents=True, exist_ok=True)
        path = SCREENS / name
        page.screenshot(path=str(path), full_page=full)
        data = path.read_bytes()
        self.result["screenshots"].append({"path": path.relative_to(ROOT).as_posix(), "scenario": self.scenario, "bytes": len(data),
                                           "sha256": hashlib.sha256(data).hexdigest()})


def dist_is_stale() -> str | None:
    """A reason when app/dist is older than the sources it is built from, else None (never trust a pre-existing dist; QA register D-20)."""
    built = (DIST / "index.html").stat().st_mtime
    watched = [APP / "index.html", APP / "package.json", APP / "vite.config.ts"]
    for folder in (APP / "src", APP / "css", APP / "public"):
        watched.extend(path for path in folder.rglob("*") if path.is_file())
    newer = next((path for path in watched if path.stat().st_mtime > built), None)
    return None if newer is None else f"app/dist is older than {newer.relative_to(ROOT).as_posix()}; run npm run build first"


def _port_open() -> bool:
    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", PORT)) == 0


def _http(path: str) -> dict[str, Any]:
    try:
        with urllib.request.urlopen(BASE + path, timeout=10) as response:
            body = response.read()
            status, ctype = response.status, response.headers.get("content-type", "")
    except urllib.error.HTTPError as error:
        body, status, ctype = error.read(), error.code, error.headers.get("content-type", "")
    return {"path": path, "status": status, "contentType": ctype, "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest(),
            "isPdf": body.startswith(b"%PDF"), "isPng": body.startswith(b"\x89PNG")}


def _new_context(browser: Any, run: Run, label: str) -> BrowserContext:
    context = browser.new_context(service_workers="allow", viewport={"width": 412, "height": 915})
    context.route(EPA, lambda route: (run.result["epaBlocked"].append(route.request.url), route.abort()))
    context.add_init_script(OPEN_HOOK)
    errors = run.result["consoleErrors"].setdefault(label, [])
    context.on("page", lambda p: (p.on("pageerror", lambda e: errors.append(f"pageerror: {e}"[:300])),
                                  p.on("console", lambda m: errors.append(m.text[:300]) if m.type == "error" else None)))
    return context


def _start(page: Page) -> None:
    page.goto(BASE, wait_until="domcontentloaded")
    page.get_by_role("button", name=ES["limitations.accept"]).click()


def _search(page: Page, query: str) -> None:
    page.wait_for_function("() => { const b = document.querySelector('form button.primary'); return b !== null && !b.disabled; }")
    page.get_by_role("searchbox").fill(query)
    page.get_by_role("button", name=ES["search.button"]).click()


def _open_result(page: Page, name: str) -> None:
    """Open a search result (the saved-products list may hold a link with the same product name)."""
    page.locator("li[data-match]").get_by_role("link", name=name).click()


def _confirm(page: Page, boxes: int, *, language: dict[str, str] = ES) -> None:
    for index in range(boxes):
        page.get_by_role("checkbox").nth(index).check()
    page.get_by_role("button", name=language["identity.confirm"]).click()


def _rng(text: str, first: int, last: int) -> str:
    return text.replace("{range}", f"{first}–{last}")


def scenarios(browser: Any, run: Run) -> None:
    index = json.loads((PUBLIC / "index.json").read_text(encoding="utf-8"))
    para = next(p for p in index["products"] if p["productId"] == "87290-35")
    lannate = next(p for p in index["products"] if p["productId"] == "61842-55")
    pkg = json.loads((PUBLIC / para["labels"][0]["path"]).read_text(encoding="utf-8"))
    label = pkg["label"]
    derived_sha, composite_sha = label["documentSha256"], label["sha256"]
    review = json.loads((ROOT / "data" / "review-candidates" / f"{PARAQUAT_ID}.json").read_text(encoding="utf-8"))
    pending_spanish = [c["esTextVerbatim"] for c in review["candidates"] if len(c["esTextVerbatim"]) >= 12]  # compared, never printed
    ppls = json.loads((ROOT / "benchmark" / "g1" / "corpus" / "ppls" / "87290-35.json").read_text(encoding="utf-8"))
    item = next(i for i in ppls["items"] if i.get("eparegno") == "87290-35")

    context = _new_context(browser, run, "main")
    requests: list[str] = []
    context.on("request", lambda r: requests.append(r.url))
    page = context.new_page()
    page.set_default_timeout(30_000)

    # ---------------------------------------------------------------- A: brand search, explicit confirmation
    run.scenario = "A"
    try:
        run.check("brand verified ACTIVE in the preserved PPLS record", BRAND in [b["altbrandname"] for b in item.get("altbrandnames") or []]
                  and item.get("product_status") == "Active", {"record": "benchmark/g1/corpus/ppls/87290-35.json", "field": "altbrandnames"})
        _start(page)
        _search(page, BRAND)
        hit = page.locator('li[data-match="BRAND"]')
        hit.first.wait_for()
        run.check("one BRAND result naming the brand and resolving 87290-35", hit.count() == 1 and BRAND in hit.inner_text()
                  and "EPA 87290-35" in hit.inner_text() and page.locator("li[data-match]").count() == 1, hit.inner_text())
        run.check("nothing opened or downloaded by the search", page.evaluate("() => location.hash") in ("", "#/")
                  and not any("/data/packages/" in u or u.endswith(".pdf") for u in requests))
        run.shot(page, "n4-a-search-fbn-paraquat-3-sl.png")
        _open_result(page, para["name"])
        page.get_by_role("heading", name=ES["identity.title"]).wait_for()
        boxes = page.get_by_role("checkbox")
        run.check("two unticked confirmations (name, registration number)", boxes.count() == 2 and not any(boxes.nth(i).is_checked() for i in range(2)))
        page.get_by_role("button", name=ES["identity.confirm"]).click()
        run.check("confirming without the ticks is refused", page.locator(".err").inner_text() == ES["identity.warn"])
        run.check("no package or PDF requested before explicit confirmation", not any("/data/packages/" in u or u.endswith(".pdf") for u in requests))
        run.shot(page, "n4-a-confirm-paraquat.png", full=True)
        before = len(requests)
        _confirm(page, 2)
        page.locator('[data-action="open-original"]').wait_for(timeout=60_000)
        fetched = requests[before:]
        run.check("download starts only after confirmation", any("/data/packages/087290-00035-20220824/" in u for u in fetched))
    except Exception as error:  # noqa: BLE001 - recorded in the result, the run continues
        run.fail(error)

    # ---------------------------------------------------------------- B: First Aid, English crop, derived extract
    run.scenario = "B"
    try:
        first_aid = page.locator("section.sec").filter(has=page.get_by_role("heading", name="FIRST AID"))
        run.check("First Aid section present", first_aid.count() == 1)
        button = first_aid.locator("button.evidence-open").first
        statement_id = button.get_attribute("data-statement")
        ev = next(s["evidence"] for s in pkg["statements"] if s["id"] == statement_id)
        button.click()
        viewer = page.locator("section.evidence")
        crop = viewer.locator("figure.evidence-crop img")
        crop.wait_for()
        crop.evaluate("(img) => img.decode()")
        image = crop.evaluate(IMG_SHA)
        run.check("English crop rendered from a verified local blob", image["src"] == "blob:" and image["rendered"] and image["sha256"] == ev["cropSha256"]
                  and "/crops/en/" in ev["cropPath"], {"statement": statement_id, "cropPath": ev["cropPath"], "sha256": image["sha256"]})
        text = viewer.inner_text()
        run.check("crop names its source document, page and container hash", ev["documentId"] in text and f"SHA-256 {ev['containerSha256']}" in text
                  and viewer.locator(f'[data-crop-sha256="{ev["cropSha256"]}"]').count() == 1, {"documentId": ev["documentId"], "page": ev["pageNumber"]})
        run.check("no bilingual full page and no region overlay", viewer.locator("[data-page-image='REVIEWER_ONLY']").count() == 1
                  and viewer.locator(".page-overlay").count() == 0 and viewer.locator("figure.evidence-page").count() == 0)
        viewer.scroll_into_view_if_needed()
        run.shot(page, "n4-b-first-aid-english-crop.png")
        disclosure = page.locator('[data-derived-extract="label-file"]')
        dtext = disclosure.inner_text()
        run.check("derived extract identified and disclosed", _rng(ES["source.derived"], 1, 40) in dtext and f"SHA-256 {derived_sha}" in dtext
                  and f"SHA-256 {composite_sha}" in dtext, dtext)
        open_button = page.get_by_role("button", name=_rng(ES["reader.derived"], 1, 40))
        open_button.click()
        opened = page.evaluate(LAST_OPENED)
        run.check("the document action opens exactly the derived extract", opened is not None and opened.get("sha256") == derived_sha
                  and opened.get("bytes") == label["documentBytes"] and opened.get("head") == "%PDF-" and opened["url"] == "blob:", opened)
        page.evaluate("() => window.scrollTo(0, 0)")
        run.shot(page, "n4-b-derived-extract-disclosure.png")
        run.check("no link to the composite or the EPA URL serving it", page.locator(f'a[href*="{PARAQUAT_ID}.pdf"]').count() == 0)
        probes = [_http(f"data/labels/{PARAQUAT_ID}.pdf"), _http("data/labels/087290-00035-20181114.pdf"),
                  _http(f"data/evidence/{PARAQUAT_ID}/crops/es/{Path(ev['cropPath']).name}"), _http(f"data/evidence/{PARAQUAT_ID}/pages/page-41.png")]
        run.check("composite, 2018 supplement, Spanish crops and bilingual pages are not served",
                  all(not (p["isPdf"] or p["isPng"]) and p["sha256"] != composite_sha for p in probes), probes)
        dist_hits = [p.relative_to(DIST).as_posix() for p in DIST.rglob("*") if p.is_file() and (
            p.name == f"{PARAQUAT_ID}.pdf" or "/crops/es/" in p.as_posix() or "/pages/" in p.relative_to(DIST).as_posix()
            or (p.suffix == ".pdf" and hashlib.sha256(p.read_bytes()).hexdigest() == composite_sha))]
        run.check("app/dist contains no composite PDF, Spanish crop or page image", dist_hits == [], dist_hits)
    except Exception as error:  # noqa: BLE001
        run.fail(error)

    # ---------------------------------------------------------------- C: English + exact notice + separate chip, no pending Spanish
    run.scenario = "C"
    try:
        rows = page.evaluate("""() => [...document.querySelectorAll('article.row')].map((a) => ({ status: a.dataset.status,
          en: a.querySelector('.en')?.textContent ?? '', none: a.querySelector('.none')?.textContent ?? null, es: a.querySelector('.es') !== null,
          chip: a.querySelector('.chip')?.dataset.reason ?? null, chipText: a.querySelector('.chip')?.textContent ?? null,
          chipInsideNotice: a.querySelector('.none .chip') !== null }))""")
        by_id = [s["en"] for s in pkg["statements"]]
        run.check("35 statements, all PENDING_REVIEW", len(rows) == 35 and {r["status"] for r in rows} == {"PENDING_REVIEW"})
        # D-01 (DEC-028): the reading view shows the stored English with exactly one substitution, the verified bullet glyph; nothing else may differ.
        run.check("English source shown for every statement (only the verified bullet glyph is mapped)",
                  all(r["en"].endswith(en.replace("(cid:120)", "•")) for r, en in zip(rows, by_id, strict=True)))
        run.check("exact I8 notice on every statement", all(r["none"] == ES["reader.none"] for r in rows), ES["reader.none"])
        run.check("reason chip is a separate element", all(r["chip"] == "PENDING_HUMAN_REVIEW" and r["chipText"] == ES["reason.PENDING_HUMAN_REVIEW"]
                                                            and not r["chipInsideNotice"] for r in rows))
        run.check("no Spanish rendering element", not any(r["es"] for r in rows))
        body = page.evaluate("() => document.body.innerText")
        run.check("no pending candidate Spanish anywhere on the page", not any(es in body for es in pending_spanish), {"candidatesCompared": len(pending_spanish)})
        run.check("no Spanish crop or bilingual page image ever requested", not any("/crops/es/" in u or "/pages/" in u for u in requests))
        page.locator("article.row").first.scroll_into_view_if_needed()
        run.shot(page, "n4-c-english-notice-reason-chip.png")
    except Exception as error:  # noqa: BLE001
        run.fail(error)

    # ---------------------------------------------------------------- D: verified storage, offline reload
    run.scenario = "D"
    try:
        tamper = _new_context(browser, run, "tamper")
        tamper.route(re.compile(r".*/data/labels/.*-main-p01-40\.pdf$"), lambda route: route.fulfill(status=200, content_type="application/pdf",
                                                                                                 body=b"%PDF-1.7\n% altered\n"))
        tp = tamper.new_page()
        tp.set_default_timeout(30_000)
        _start(tp); _search(tp, BRAND)
        _open_result(tp, para["name"])
        tp.get_by_role("heading", name=ES["identity.title"]).wait_for()
        _confirm(tp, 2)
        tp.locator(".err").wait_for()
        stored = tp.evaluate(IDB_SUMMARY)
        run.check("an altered extract is rejected before storage and nothing is stored", tp.locator(".err").inner_text() == ES["save.integrity"]
                  and stored["packages"] == [] and stored["documents"] == [] and stored["evidence"] == [], {"message": tp.locator(".err").inner_text()})
        tamper.close()

        summary = page.evaluate(IDB_SUMMARY)
        docs, evidence = summary["documents"], summary["evidence"]
        run.check("one package stored", [p["key"] for p in summary["packages"]] == [f"87290-35/{PARAQUAT_ID}"])
        run.check("stored document is the derived extract, hash re-verified", len(docs) == 1 and docs[0]["actual"] == docs[0]["recorded"] == derived_sha
                  and docs[0]["bytes"] == label["documentBytes"] and docs[0]["head"] == "%PDF-", docs)
        run.check("composite absent from IndexedDB", all(d["actual"] != composite_sha for d in docs))
        expected = {s["evidence"]["cropPath"]: s["evidence"]["cropSha256"] for s in pkg["statements"]}
        run.check("35 English crops stored, each hash re-verified; no Spanish crop or page image",
                  {e["path"]: e["actual"] for e in evidence} == expected and all(e["actual"] == e["recorded"] for e in evidence)
                  and not any("/crops/es/" in e["path"] or "/pages/" in e["path"] for e in evidence), {"count": len(evidence)})
        ready = page.evaluate("async () => { const r = await navigator.serviceWorker.ready; return r.active !== null; }")
        run.check("service worker active before going offline", ready is True)
        page.evaluate("() => { location.hash = '#/'; }")  # reload at the home route (the reader needs an in-memory confirmation)
        page.get_by_role("searchbox").wait_for()
        context.set_offline(True)
        offline_from = len(requests)
        page.reload(wait_until="domcontentloaded")
        page.locator(".connection.offline").wait_for()
        _search(page, BRAND)
        _open_result(page, para["name"])
        page.get_by_role("heading", name=ES["identity.title"]).wait_for()
        _confirm(page, 2)
        page.locator('[data-action="open-original"]').wait_for()
        run.check("offline reload: catalog search, product and reader available", page.get_by_role("heading", name=para["name"]).count() == 1)
        fa = page.locator("section.sec").filter(has=page.get_by_role("heading", name="FIRST AID"))
        offline_button = fa.locator("button.evidence-open").first
        offline_id = offline_button.get_attribute("data-statement")
        offline_ev = next(s["evidence"] for s in pkg["statements"] if s["id"] == offline_id)
        offline_button.click()
        crop = page.locator("section.evidence figure.evidence-crop img")
        crop.wait_for()
        crop.evaluate("(img) => img.decode()")
        offline_image = crop.evaluate(IMG_SHA)
        run.check("offline: English crop renders from IndexedDB", offline_image["src"] == "blob:" and offline_image["rendered"]
                  and offline_image["sha256"] == offline_ev["cropSha256"], offline_image)
        page.get_by_role("button", name=_rng(ES["reader.derived"], 1, 40)).click()
        opened = page.evaluate(LAST_OPENED)
        run.check("offline: derived extract opens from IndexedDB", opened is not None and opened.get("sha256") == derived_sha, opened)
        again = page.evaluate(IDB_SUMMARY)
        run.check("offline: composite and Spanish crops still absent", all(d["actual"] != composite_sha for d in again["documents"])
                  and not any("/crops/es/" in e["path"] for e in again["evidence"]))
        run.check("offline: no data request reached the network", not any("/data/packages/" in u or u.endswith(".pdf") for u in requests[offline_from:]
                                                                          if not u.startswith("blob:")), requests[offline_from:][:10])
        page.locator("section.evidence").scroll_into_view_if_needed()
        run.shot(page, "n4-d-offline-reader-crop.png")
        context.set_offline(False)
    except Exception as error:  # noqa: BLE001
        run.fail(error)
        context.set_offline(False)

    # ---------------------------------------------------------------- E: 352-384 transfer
    run.scenario = "E"
    try:
        page.evaluate("() => { location.hash = '#/'; }")
        page.get_by_role("searchbox").wait_for()
        before = len(requests)
        _search(page, "352-384")
        hit = page.locator('li[data-match="TRANSFER"]')
        hit.first.wait_for()
        run.check("352-384 resolves to one TRANSFER result (not an alias)", hit.count() == 1 and page.locator("li[data-match]").count() == 1
                  and hit.locator('[data-relation="TRANSFER"] strong').inner_text() == "352-384 → 61842-55", hit.inner_text())
        run.check("nothing selected by the search", page.evaluate("() => location.hash") in ("", "#/"))
        _open_result(page, lannate["name"])
        banner = page.locator('.relationship[data-relation="TRANSFER"]')
        banner.wait_for()
        run.check("route keeps the number the user typed", page.evaluate("() => location.hash") == "#/p/61842-55?via=352-384")
        date = banner.locator('[data-transfer-date="SOURCE_PROVIDED"]').inner_text()
        run.check("transfer, source-provided date and previous company shown", "2023-01-12" in date and ES["rel.transfer.title"] in banner.inner_text()
                  and "CORTEVA AGRISCIENCE, LLC" in banner.inner_text(), date)
        boxes = page.get_by_role("checkbox")
        run.check("three unticked acknowledgements", boxes.count() == 3 and not any(boxes.nth(i).is_checked() for i in range(3)))
        run.shot(page, "n4-e-transfer-352-384-es.png")
        _confirm(page, 2)
        run.check("two of three acknowledgements is refused", page.locator(".err").inner_text() == ES["identity.warn"]
                  and not any("/data/packages/061842-00055" in u for u in requests[before:]))
        page.get_by_role("button", name=ES["lang.toggle"]).click()
        banner.locator('[data-transfer-date="SOURCE_PROVIDED"]').wait_for()
        date_en = banner.locator('[data-transfer-date="SOURCE_PROVIDED"]').inner_text()
        run.check("English view shows 12 January 2023", "12 January 2023" in date_en and EN["rel.transfer.body"] in banner.inner_text(), date_en)
        run.shot(page, "n4-e-transfer-352-384-en.png")
        page.get_by_role("checkbox").nth(2).check()
        page.get_by_role("button", name=EN["identity.confirm"]).click()
        page.get_by_role("heading", name=lannate["name"]).wait_for(timeout=60_000)
        run.check("all three acknowledgements open the Lannate label", any("/data/packages/061842-00055-20250729/" in u for u in requests[before:]))
        run.check("Lannate keeps its OCR limit", page.locator('[data-reason="OCR_REQUIRED"]').count() >= 1)
        page.get_by_role("button", name=EN["lang.toggle"]).click()
    except Exception as error:  # noqa: BLE001
        run.fail(error)
    context.close()

    # ---------------------------------------------------------------- F: first-ever offline state
    run.scenario = "F"
    try:
        fresh = _new_context(browser, run, "first-offline")
        fresh.route(re.compile(r".*/data/.*"), lambda route: route.abort())  # data never reachable on this first visit
        fp = fresh.new_page()
        fp.set_default_timeout(30_000)
        _start(fp)
        fp.wait_for_function("async () => (await navigator.serviceWorker.ready).active !== null")
        fresh.set_offline(True)
        fp.reload(wait_until="domcontentloaded")
        notice = fp.locator('[data-catalog="UNAVAILABLE"]')
        notice.wait_for()
        run.check("offline first visit says the catalog is not on the device yet", notice.inner_text() == ES["catalog.unavailable"])
        run.check("search is disabled, not answered with 'not found'", fp.get_by_role("button", name=ES["search.button"]).is_disabled())
        fp.get_by_role("searchbox").fill("87290-35")
        fp.get_by_role("searchbox").press("Enter")
        run.check("pressing Enter does not report the product as missing", fp.get_by_text(ES["search.none"], exact=True).count() == 0)
        fp.evaluate("() => { location.hash = '#/p/87290-35'; }")
        fp.locator('main [data-catalog="UNAVAILABLE"]').wait_for()
        run.check("a product link without a catalog also shows the catalog notice", fp.get_by_text(ES["search.none"], exact=True).count() == 0)
        fp.evaluate("() => { location.hash = '#/'; }")
        notice.wait_for()
        run.shot(fp, "n4-f-first-offline-no-catalog.png")
        summary = fp.evaluate(IDB_SUMMARY)
        run.check("no catalog, package or document stored", summary["catalog"] == 0 and summary["packages"] == [] and summary["documents"] == [])
        fresh.close()
    except Exception as error:  # noqa: BLE001
        run.fail(error)


def main() -> int:
    if not (DIST / "index.html").is_file():
        sys.stderr.write("app/dist is missing; run npm run build first\n")
        return 2
    stale = dist_is_stale()
    if stale is not None:
        sys.stderr.write(stale + "\n")
        return 2
    if _port_open():
        sys.stderr.write(f"port {PORT} is already in use; stop the other server first\n")
        return 2
    run = Run()
    PREVIEW_LOG.parent.mkdir(parents=True, exist_ok=True)
    with PREVIEW_LOG.open("w", encoding="utf-8") as log:
        preview = subprocess.Popen(f"npm run preview -- --port {PORT} --strictPort", cwd=APP, shell=True, stdout=log, stderr=subprocess.STDOUT)
        try:
            deadline = time.monotonic() + 60  # one bounded readiness wait for the preview server
            while not _port_open():
                if preview.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("npm run preview did not start")
                time.sleep(0.5)
            run.result["preview"] = {"command": f"npm run preview -- --port {PORT} --strictPort", "index": _http("")["status"]}
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=str(CHROME) if CHROME.exists() else None, headless=True)
                run.result["browser"] = f"Chromium {browser.version}"
                scenarios(browser, run)
                browser.close()
        except Exception as error:  # noqa: BLE001
            run.result["error"] = repr(error)[:600]
        finally:
            subprocess.run(["taskkill", "/PID", str(preview.pid), "/T", "/F"], capture_output=True, check=False)
            preview.wait(timeout=30)
    statuses = {name: s["status"] for name, s in run.result["scenarios"].items()}
    count = sum(len(s["checks"]) for s in run.result["scenarios"].values())
    failed = [f"{name}: {c['check']}" for name, s in run.result["scenarios"].items() for c in s["checks"] if not c["pass"]]
    ok = (set(statuses) == set("ABCDEF") and all(v == "PASS" for v in statuses.values()) and not run.result["epaBlocked"]
          and "error" not in run.result)
    run.result.update({"status": "PASS" if ok else "FAIL", "scenarioStatus": statuses, "checks": count, "failedChecks": failed})
    RESULT.parent.mkdir(parents=True, exist_ok=True)
    RESULT.write_text(json.dumps(run.result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    sys.stdout.write(json.dumps({"status": run.result["status"], "scenarioStatus": statuses, "checks": count,
                                 "failedChecks": failed, "epaBlocked": len(run.result["epaBlocked"]),
                                 "screenshots": len(run.result["screenshots"]), "result": RESULT.relative_to(ROOT).as_posix()}, ensure_ascii=False) + "\n")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
