"""Optional real-browser smoke check. From repo root:
    python -m pip install playwright && python -m playwright install chromium
    python tests/browser/homepage_smoke.py
Set CHROMIUM_PATH to use an existing Chromium binary; PROOF_DIR to retain screenshots.
The server and download checks are local. External fonts and the stats API are stubbed.
"""

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from functools import partial
from threading import Thread
from pathlib import Path
import os
import tempfile
from playwright.sync_api import sync_playwright, expect


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


proofs = Path(
    os.environ.get("PROOF_DIR") or tempfile.mkdtemp(prefix="introhater-home-")
)
proofs.mkdir(parents=True, exist_ok=True)
server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory="docs"))
Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}"
with sync_playwright() as p:
    browser = p.chromium.launch(
        executable_path=os.environ.get("CHROMIUM_PATH") or None,
        args=["--disable-dev-shm-usage"],
    )
    for w, h in [(1363, 936), (768, 1024), (390, 844), (320, 667)]:
        ctx = browser.new_context(
            viewport={"width": w, "height": h},
            reduced_motion="reduce",
            is_mobile=w < 500,
            has_touch=w < 500,
        )
        page = ctx.new_page()
        errs = []
        page.on("pageerror", lambda err: errs.append(str(err)))
        page.route(
            "**/api/stats",
            lambda r: r.fulfill(
                json={
                    "episodeCount": 100,
                    "showCount": 25,
                    "segments": 500,
                    "savedTime": 36000,
                }
            ),
        )
        page.route("https://fonts.googleapis.com/**", lambda r: r.abort())
        page.route("https://fonts.gstatic.com/**", lambda r: r.abort())
        page.goto(url, wait_until="networkidle", timeout=55000)
        print(
            "layout",
            w,
            page.evaluate(
                """() => ({screen:innerWidth,body:document.documentElement.scrollWidth,h:document.documentElement.scrollHeight,font:document.fonts.check("14px Anton")})"""
            ),
            flush=True,
        )
        assert page.evaluate("document.documentElement.scrollWidth") == w
        assert page.evaluate("document.fonts.check('14px Anton')")
        assert page.evaluate(
            """() => {const span=document.querySelector('h1 span:last-child'); const range=document.createRange();range.selectNodeContents(span);const r=range.getBoundingClientRect();const pitch=document.querySelector('.pitch').getBoundingClientRect();return r.right < pitch.right + 1 && r.left >= pitch.left - 1}"""
        )
        if w > 1000:
            assert page.evaluate("document.documentElement.scrollHeight<=innerHeight")
        expect(page.locator("#player")).to_have_attribute("data-phase", "still")
        assert page.locator("video").evaluate_all("(v) => v.every(x=>x.paused)")
        api = page.get_by_role("link", name="Explore the API")
        expect(api).to_be_visible()
        assert page.request.get(url + api.get_attribute("href")).ok
        cta = page.get_by_role("button", name="Choose your setup")
        cta.focus()
        page.keyboard.press("Enter")
        dialog = page.get_by_role("dialog", name="Choose your setup")
        expect(dialog).to_be_visible()
        assert dialog.locator(".option").count() == 8
        for name in (
            "Chrome",
            "Firefox",
            "Stremio",
            "Stremio Enhanced",
            "Jellyfin",
            "Emby",
            "Kodi",
            "mpv",
        ):
            expect(
                dialog.locator(".option").filter(has_text=name).first
            ).to_be_visible()
        for link in dialog.locator("a[download]").all():
            with page.expect_download() as dl:
                link.click()
            assert dl.value.suggested_filename == Path(link.get_attribute("href")).name
            assert not dl.value.failure()
        page.screenshot(path=str(proofs / f"picker-{w}.png"))
        page.keyboard.press("Escape")
        expect(dialog).not_to_be_visible()
        expect(cta).to_be_focused()
        menu = page.get_by_role("button", name="Menu", exact=True)
        menu.click()
        expect(page.get_by_role("navigation", name="More navigation")).to_be_visible()
        expect(page.get_by_role("link", name="Leaderboard")).to_be_visible()
        page.keyboard.press("Escape")
        expect(menu).to_be_focused()
        expect(menu).to_have_attribute("aria-expanded", "false")
        menu.click()
        page.locator("#mobileMenu button[data-open=about]").click()
        expect(page.locator("#about")).to_be_visible()
        page.keyboard.press("Escape")
        expect(menu).to_be_focused()
        for ctrl in page.locator(".control").all():
            box = ctrl.bounding_box()
            assert box["width"] >= 44 and box["height"] >= 44, box
        page.screenshot(path=str(proofs / f"home-{w}.png"), full_page=True)
        if w >= 1000:
            page.emulate_media(reduced_motion="no-preference")
            expect(
                page.get_by_role("button", name="Pause demonstration")
            ).to_be_visible()
            page.get_by_role("button", name="Pause demonstration").click()
            expect(
                page.get_by_role("button", name="Play demonstration")
            ).to_be_visible()
            page.get_by_role("button", name="Replay skip").click()
            expect(page.locator("#player")).to_have_attribute(
                "data-phase", "after", timeout=15000
            )
            expect(page.locator("#vidShow")).to_have_class("clip ready")
            page.get_by_role("button", name="Enter fullscreen").click()
            expect(page.get_by_role("button", name="Exit fullscreen")).to_be_visible()
            page.get_by_role("button", name="Exit fullscreen").click()
        assert not errs, errs
        print(
            f"PASS {w}x{h}: hero, API, 8 chooser cards, five actual downloads, keyboard, menu focus, touch targets, reduced motion"
            + ("; plus video skip, pause, replay, fullscreen" if w >= 1000 else ""),
            flush=True,
        )
        # Losing even the local display font must not widen the viewport.
        page.route("**/assets/fonts/*.woff2", lambda r: r.abort())
        page.reload(wait_until="networkidle")
        assert page.evaluate("document.documentElement.scrollWidth") == w
        assert page.evaluate("""() => {
            const r=document.createRange();r.selectNodeContents(document.querySelector('h1 span:last-child'));
            const box=r.getBoundingClientRect(), pitch=document.querySelector('.pitch').getBoundingClientRect();
            return box.right<=pitch.right+1 && box.left>=pitch.left-1;
        }""")
        print(f"PASS {w}px local font failure fallback")
        ctx.close()
    browser.close()
server.shutdown()

print(f"Proofs: {proofs}")
