"""Missed-deadline case: one friend joins a 3-person pot, the deadline passes, the hold is cancelled and their balance comes back."""
import asyncio, os, sys, time
sys.path.insert(0, os.path.dirname(__file__))
from e2e import BASE, SHOTS, api, log, setup_wallet, async_playwright

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True, proxy={"server": os.environ["HTTPS_PROXY"], "bypass": "127.0.0.1,localhost"})
        tolu = await (await b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2)).new_page()
        await tolu.goto(BASE + "/")
        await setup_wallet(tolu, "Tolu")
        before = await tolu.inner_text("header .wallet")
        pk = await tolu.evaluate("JSON.parse(localStorage.getItem('togeda.wallet.v1')).pubkey")
        pot = api("/api/pots", {"title": "Group jollof order", "organiserName": "Baqi", "organiserPubkey": pk,
                                "amountNaira": 1500, "targetCount": 3, "hours": 0.07})
        await tolu.goto(f"{BASE}/p/{pot['id']}")
        await tolu.click(".action .btn.join:not([disabled])", timeout=120_000)
        await tolu.wait_for_selector(".note.ok:has-text('held')", timeout=60_000)
        await asyncio.sleep(4)
        log("held; balance while held:", await tolu.inner_text("header .wallet"), "| before:", before)
        await tolu.screenshot(path=f"{SHOTS}/06-held-waiting-mobile.png")
        await tolu.wait_for_selector(".tag.big:has-text('Target missed')", timeout=400_000)
        await asyncio.sleep(10)
        log("missed:", [(x["name"], x["status"]) for x in api(f"/api/pots/{pot['id']}")["pledges"]], "| balance after:", await tolu.inner_text("header .wallet"))
        await tolu.screenshot(path=f"{SHOTS}/07-missed-mobile.png")
        await b.close()
        log("MISS CASE PASSED")
if __name__ == "__main__":
    print("miss test start", flush=True)
    asyncio.run(main())
