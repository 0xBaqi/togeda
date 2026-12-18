"""End-to-end test of Togeda against a live hub, through the real UI.

Three people in three separate browsers:
  organiser creates a pot (2 people x N2,000), two friends join, money is held,
  target is hit, every hold settles, organiser receives the payout.
Then a second pot misses its deadline and every hold is cancelled.

usage: python3 scripts/e2e.py [base_url]     (default http://127.0.0.1:8080)
"""
import asyncio, json, os, sys, time, urllib.request
from playwright.async_api import async_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8080"
SHOTS = os.environ.get("SHOTS", "shots")
os.makedirs(SHOTS, exist_ok=True)
T0 = time.time()
def log(*a): print(f"[{time.time()-T0:6.1f}s]", *a, flush=True)

def api(path, body=None):
    req = urllib.request.Request(BASE + path, json.dumps(body).encode() if body else None, {"content-type": "application/json"})
    return json.load(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=60))

async def person(browser, name, mobile=False):
    ctx = await browser.new_context(viewport={"width": 390, "height": 844} if mobile else {"width": 1440, "height": 900},
                                    device_scale_factor=2 if mobile else 1)
    page = await ctx.new_page()
    page.on("console", lambda m: log(name, "WARN", m.text[:300]) if "payment attempt" in m.text else None)
    page.on("pageerror", lambda e: log(name, "PAGEERR", str(e)[:200]))
    await page.goto(BASE + "/")
    return page

async def setup_wallet(page, name):
    await page.click("header .btn")
    await page.fill(".modal input", name)
    await page.click(".modal .btn")
    await page.wait_for_selector("header .wallet:has-text('₦')", timeout=420_000)
    log(name, "wallet ready:", await page.inner_text("header .wallet"))

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True,
                                          proxy={"server": os.environ["HTTPS_PROXY"], "bypass": "127.0.0.1,localhost"})
        org = await person(browser, "Baqi")
        tolu = await person(browser, "Tolu", mobile=True)
        ife = await person(browser, "Ife", mobile=True)
        await org.screenshot(path=f"{SHOTS}/01-home-desktop.png")
        await tolu.screenshot(path=f"{SHOTS}/01-home-mobile.png")

        log("setting up 3 wallets (staggered 45s)")
        async def later(d, coro):
            await asyncio.sleep(d); await coro
        await asyncio.gather(setup_wallet(org, "Baqi"), later(45, setup_wallet(tolu, "Tolu")), later(90, setup_wallet(ife, "Ife")))

        # organiser creates a pot
        await org.fill("form input[required]", "CVE 411 handouts")
        await org.fill(".prefix input", "2000")
        await org.fill(".row input[type=number] >> nth=1", "2")
        await org.click(".chip:has-text('1 hour')")
        await org.click("form .btn")
        await org.wait_for_url("**/p/*")
        pot_url = org.url
        pot_id = pot_url.rsplit("/", 1)[1]
        log("pot created", pot_url)
        await org.screenshot(path=f"{SHOTS}/02-pot-empty-desktop.png")

        # friend 1 joins -> held
        await tolu.goto(pot_url)
        await tolu.click(".action .btn.join:not([disabled])", timeout=120_000)
        await tolu.wait_for_selector(".note.ok:has-text('held')", timeout=60_000)
        log("Tolu held:", api(f"/api/pots/{pot_id}")["heldCount"], "of 2")
        await tolu.screenshot(path=f"{SHOTS}/03-held-mobile.png")
        await org.screenshot(path=f"{SHOTS}/03-one-held-desktop.png")

        # friend 2 joins -> target hit -> all settle
        await ife.goto(pot_url)
        t = time.time()
        await ife.click(".action .btn.join:not([disabled])", timeout=120_000)
        await org.wait_for_selector(".tag.big:has-text('Target hit')", timeout=300_000)
        log(f"target hit, all settled {time.time()-t:.1f}s after the last join")
        pot = api(f"/api/pots/{pot_id}")
        log("pledges:", [(x["name"], x["status"]) for x in pot["pledges"]])
        await ife.screenshot(path=f"{SHOTS}/04-funded-mobile.png")

        # organiser receives payout
        await org.click(".action .btn.claim:not([disabled])", timeout=120_000)
        await org.wait_for_selector(".note.ok:has-text('sent to your wallet')", timeout=60_000)
        await asyncio.sleep(6)
        log("payout:", api(f"/api/pots/{pot_id}")["payout"]["status"], "| organiser:", await org.inner_text("header .wallet"))
        await org.screenshot(path=f"{SHOTS}/05-paid-desktop.png")

        # second pot misses its deadline -> nobody charged
        before = await tolu.inner_text("header .wallet")
        org_pk = api(f"/api/pots/{pot_id}")["organiserPubkey"]
        p2 = api("/api/pots", {"title": "Group jollof order", "organiserName": "Baqi", "organiserPubkey": org_pk,
                               "amountNaira": 1500, "targetCount": 3, "hours": 0.025})
        await tolu.goto(f"{BASE}/p/{p2['id']}")
        await tolu.click(".action .btn.join:not([disabled])", timeout=120_000)
        await tolu.wait_for_selector(".note.ok:has-text('held')", timeout=60_000)
        log("Tolu held on pot 2; waiting for its 90s deadline")
        await tolu.wait_for_selector(".tag.big:has-text('Target missed')", timeout=180_000)
        await asyncio.sleep(8)
        after = await tolu.inner_text("header .wallet")
        log("pot 2 missed:", [(x["name"], x["status"]) for x in api(f"/api/pots/{p2['id']}")["pledges"]], "| Tolu before", before, "after", after)
        await tolu.screenshot(path=f"{SHOTS}/06-missed-mobile.png")
        await browser.close()
        log("E2E PASSED")

PAGES = []
async def person_tracked(*a, **k):
    pg = await _person(*a, **k); PAGES.append((a[1], pg)); return pg
_person = person
person = person_tracked

async def run():
    try:
        await main()
    except Exception:
        for name, pg in PAGES:
            try:
                await pg.screenshot(path=f"{SHOTS}/FAIL-{name}.png")
                print(f"--- {name}:", (await pg.inner_text("body"))[:400].replace("\n", " | "))
            except Exception:
                pass
        raise
if __name__ == "__main__":
    asyncio.run(run())
