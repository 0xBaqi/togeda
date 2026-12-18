# Togeda

**Nobody pays until everybody pays.**

Togeda is all-or-nothing group contributions for students and small groups: class handouts, a trip, a bulk food order. Everyone's money is **held**, not sent. If the target is reached by the deadline, every payment goes through at the same moment. If it isn't, every hold is released and nobody is charged, so there's nothing to refund and nobody to chase.

Built for the *Show Me the Use Case: Fiber Network Product Hackathon* (Nervos, December 2026).

- Demo video (94 s, real testnet payments): https://youtu.be/eqG-5kflrbU
- Hosted app: https://togeda.baronal.xyz (demo mode, see below)
- Run it live on testnet yourself: `scripts/run-local.sh`

## Why Fiber

Today a class rep collects transfers on WhatsApp. If the order falls through, the rep has to send money back to each person by hand, and some never get it back. The money moves first and the decision comes later.

Fiber **hold invoices** reverse that order. A payment can be locked in the payer's channel and only released when the receiver reveals the secret (the preimage). Togeda uses that as the core of the product:

1. Each contributor pays a hold invoice issued by the Togeda hub. The money leaves their available balance but doesn't settle.
2. The hub watches the pot. When the number of held payments reaches the target, it settles **all** of them.
3. If the deadline passes first, it cancels **all** of them, and the money is back in each payer's channel.

Payments settle in under a second, cost a fraction of a cent, and need no on-chain transaction per contribution, which makes small amounts like ₦1,500 practical.

## How it works

```
 contributor's browser                Togeda hub                      organiser's browser
 ┌──────────────────────┐   WS    ┌────────────────────────┐   WS    ┌──────────────────────┐
 │ Fiber node (WASM)    │◀──────▶│ fnn (Fiber node)        │◀──────▶│ Fiber node (WASM)    │
 │ keys in this browser │ channel │ + Togeda server (Node)  │ channel │                      │
 └──────────────────────┘         │   pots · hold invoices  │         └──────────────────────┘
                                  │   settle-all/cancel-all │
                                  └────────────────────────┘
```

- **Web app** (`web/`, React + Vite). Each user runs their own Fiber node in the browser (`@nervosnetwork/fiber-js`, WASM, state in IndexedDB). Amounts are shown in naira.
- **Hub** (`hub/`). A native Fiber node (`fnn` v0.11.0-rc2) plus a small Node server that:
  - issues one hold invoice per contributor (`new_invoice` with `payment_hash` only);
  - polls `get_invoice`, so `Received` means held;
  - calls `settle_invoice` for every pledge when the target is hit, or `cancel_invoice` for every pledge when the deadline passes;
  - pays the organiser when they claim, through their own invoice (`send_payment`).
- **Channels.** On setup, each user opens a 500 CKB channel to the hub. Contributors only pay, so the hub adds just the 100 CKB reserve on its side.
- **Payout channels, sized to the pot.** An organiser needs room to receive a whole pot. When a pot is created, the hub opens a channel to the organiser with exactly that much in it. The hub won't settle any hold until that channel is ready, so nobody's money is taken before the organiser can be paid. If the pot is missed, the hub closes the channel and reuses the money.

Browser nodes can't create hold invoices (fiber-js requires a preimage and has no settle call), and two browser nodes can't connect to each other directly. That's why the hub exists.

## What is real and what is simulated

| Part | Status |
|---|---|
| Fiber channels between browser nodes and the hub | **Real**, Nervos testnet |
| Contributions as hold invoices: held, then settled or cancelled | **Real**, testnet Fiber payments |
| All-or-nothing settlement, deadline cancellation, organiser payout | **Real** |
| Wallet top-up ("test money") | **Simulated deposit.** The hub's treasury sends testnet CKB. In production this would be a naira on-ramp. |
| Naira amounts | **Display rate** of 1 CKB = ₦25, fixed for the demo |
| Hosted site at vercel.app | **Demo mode.** No hub is publicly reachable yet, so payments are simulated in the browser and labelled as such. The live flow runs with `run-local.sh` and is shown in the video. |
| Togeda's 1% fee | Real deduction from the payout on testnet |

## Run it locally (real testnet payments)

```bash
./scripts/run-local.sh
```

The script downloads `fnn`, creates a hub key and a treasury key, and prints the treasury address. Claim testnet CKB for it once at https://faucet.nervos.org; the script waits for it to arrive, funds the hub, and starts everything. Then open http://localhost:8080. Use separate browser profiles to act as different people.

End-to-end test, three real users through the UI: `python3 scripts/e2e.py`.

Tested on Nervos testnet, 18 Dec 2026:
- **₦100,000 pot:** 50 separate ₦2,000 holds settled 2.5 seconds after the last one, and the organiser's browser wallet received ₦99,000 ([screenshot](docs/screenshots/08-fifty-holds-settled.png)). The 50 payments came from one native test node, not 50 browsers.
- **Three browsers through the UI:** one organiser and two contributors at ₦2,000 each. Both holds settled, and the organiser received ₦3,960.
- **Missed pot:** the hold was cancelled and the contributor's full balance came back.
- **Missed pot, hub side:** the payout channel closed and the hub's money was released.

## What students told us

Three WhatsApp conversations, 17–18 Dec 2026. Screenshots are in [`docs/validation/`](docs/validation/).

- **A class rep:** the most annoying part is people refusing to pay after everyone else has paid. Collections often go ahead anyway.
- **Two students:** both have had to get their money back. Both said they would use an app like this, one only if the majority chose it. That question was a leading one.

Nobody has used Togeda for a real collection yet.

## Known limits

- **The hub needs cash for open pots.** It locks each pot's payout while the pot is open, and refuses a pot it can't cover before anyone joins. The 100 CKB reserve per user also stays locked.
- **A pot that fills very fast waits for its payout channel**, which takes about 1–2.5 minutes to open. The money stays held, not taken, until then.
- **A missed pot's channel closes only while the organiser is online.** The hub keeps retrying.
- **Setup takes about 2 minutes** per user, while the channel opens on-chain. In a real product this happens once, at sign-up, never at payment time.
- **Many users setting up at the same moment** can collide on the hub's coins. The app retries, but concurrent onboarding needs more work.
- **Trust.** The hub decides when to settle or cancel. It can't move money that isn't held, but contributors trust it to follow the pot's rules. A future version could hand the settle secret to the organiser.
- **Hold length.** Holds last at least 4 hours (Fiber's minimum timeout) and at most 13 days.
- **Payers should come back online** before a pot closes so their channel can update. Otherwise the hub may have to close the channel on-chain.

## Roadmap

1. Hosted hub with a public WSS endpoint, so the hosted site runs live instead of in demo mode.
2. Naira on-ramp and off-ramp partner, replacing the simulated top-up.
3. Organiser-held settle secret, to reduce trust in the hub.
4. Recurring pots (monthly dues) and partial targets ("go ahead at 80%").

## Repo

- `hub/`: Togeda server (`server.mjs`) and Fiber hub config (`fnn/config.yml`)
- `web/`: the app
- `scripts/`: local runner and end-to-end tests
