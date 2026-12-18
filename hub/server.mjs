// Togeda hub service.
// Sits next to a Fiber node (fnn) and coordinates all-or-nothing pots:
// every contributor pays a HOLD invoice issued by the hub; when the target is
// reached the hub settles them all, if the deadline passes first it cancels them all.
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ccc } from "@ckb-ccc/core";

const env = (k, d) => process.env[k] ?? d;
const PORT = Number(env("PORT", 8080));
const FNN_RPC = env("FNN_RPC", "http://127.0.0.1:8237");
const HUB_WS = env("HUB_WS", "/ip4/127.0.0.1/tcp/8238/ws"); // address browsers dial
const NAIRA_PER_CKB = Number(env("NAIRA_PER_CKB", 25)); // demo display rate, shown in the UI
const TOPUP_CKB = Number(env("TOPUP_CKB", 620)); // stands in for a naira deposit via an on-ramp
const FEE_BPS = Number(env("FEE_BPS", 100)); // Togeda fee on funded pots: 1%
const DATA = env("DATA_FILE", path.resolve("data/pots.json"));
const WEB_DIST = env("WEB_DIST", path.resolve("../web/dist"));
const TREASURY_KEY = env("TREASURY_KEY", "");

const SHANNON = 10n ** 8n;
const hex = (n) => "0x" + BigInt(n).toString(16);
const ckbToShannon = (ckb) => BigInt(Math.round(ckb * 1e8));
const nairaToShannon = (naira) => ckbToShannon(naira / NAIRA_PER_CKB);

// ---------- Fiber RPC ----------
async function rpc(method, params) {
  const res = await fetch(FNN_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params: params === undefined ? [] : [params] }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result;
}

// ---------- tiny JSON store ----------
fs.mkdirSync(path.dirname(DATA), { recursive: true });
let db = fs.existsSync(DATA) ? JSON.parse(fs.readFileSync(DATA, "utf8")) : { pots: {}, topups: {} };
const save = () => fs.writeFileSync(DATA, JSON.stringify(db, null, 1));

function publicPot(p) {
  const { pledges, ...rest } = p;
  return {
    ...rest,
    pledges: pledges.map(({ preimage, ...x }) => x),
    heldCount: pledges.filter((x) => x.status === "held" || x.status === "settled").length,
  };
}

// ---------- treasury (testnet top-ups) ----------
const client = new ccc.ClientPublicTestnet();
const treasury = TREASURY_KEY ? true : null;
// a fresh client per top-up: the SDK caches cells in memory, and a cache that missed
// a spend (another process, a dropped tx) would keep picking an already-spent coin
const treasurySigner = () => new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), "0x" + TREASURY_KEY.replace(/^0x/, ""));
let topupQueue = Promise.resolve();
function topup(address) {
  // serialise sends so two top-ups never pick the same treasury cells
  const job = topupQueue.then(async () => {
    const treasury = treasurySigner();
    const client = treasury.client;
    const { script } = await ccc.Address.fromString(address, client);
    const tx = ccc.Transaction.from({ outputs: [{ lock: script }], outputsData: [] });
    tx.outputs[0].capacity = ccc.fixedPointFrom(String(TOPUP_CKB));
    await tx.completeInputsByCapacity(treasury);
    await tx.completeFeeBy(treasury, 1000);
    const txHash = await treasury.sendTransaction(tx);
    // wait for commit so the next top-up doesn't try to spend the same treasury cell
    await client.waitTransaction(txHash, 1, 120_000).catch(() => {});
    return txHash;
  });
  topupQueue = job.catch(() => {});
  return job;
}

// ---------- pot engine ----------
async function tick() {
  const now = Date.now();
  for (const pot of Object.values(db.pots)) {
    if (pot.status !== "open") continue;
    let changed = false;
    for (const pl of pot.pledges) {
      if (pl.status !== "awaiting") continue;
      try {
        const inv = await rpc("get_invoice", { payment_hash: pl.paymentHash });
        if (inv.status === "Received") {
          pl.status = "held";
          pl.heldAt = now;
          changed = true;
        }
      } catch {}
    }
    const held = pot.pledges.filter((p) => p.status === "held");
    if (pot.settling || held.length >= pot.targetCount) {
      // Target reached: release every held pledge together. This decision is final, so it is
      // saved first; a settle that fails is retried next tick instead of leaving a half-paid pot.
      if (!pot.settling) {
        pot.settling = true;
        save();
      }
      for (const pl of held) {
        try {
          await rpc("settle_invoice", { payment_hash: pl.paymentHash, payment_preimage: pl.preimage });
          pl.status = "settled";
          delete pl.error;
        } catch (e) {
          pl.error = String(e.message);
        }
      }
      if (pot.pledges.some((p) => p.status === "held")) {
        save();
        continue;
      }
      for (const pl of pot.pledges) if (pl.status === "awaiting") await cancel(pl);
      const total = BigInt(pot.amountShannon) * BigInt(pot.pledges.filter((p) => p.status === "settled").length);
      pot.payoutShannon = hex(payoutOf(total));
      pot.status = "funded";
      pot.closedAt = now;
      changed = true;
    } else if (now > pot.deadline) {
      // Deadline passed: nobody is charged.
      for (const pl of pot.pledges) if (pl.status === "awaiting" || pl.status === "held") await cancel(pl);
      pot.status = "failed";
      pot.closedAt = now;
      changed = true;
    }
    if (changed) save();
  }
}
async function cancel(pl) {
  try {
    await rpc("cancel_invoice", { payment_hash: pl.paymentHash });
  } catch {}
  pl.status = "cancelled";
}
let ticking = false; // a slow tick must not overlap the next one
setInterval(async () => {
  if (ticking) return;
  ticking = true;
  await tick().catch((e) => console.error("tick", e.message));
  ticking = false;
}, 3000);

// What the hub can still pay this organiser: its side of their channel, minus payouts already promised.
// Checked when a pot is created, so a pot never collects money it can't hand over.
const payoutOf = (total) => total - (total * BigInt(FEE_BPS)) / 10000n;
async function payable(pubkey) {
  const { channels } = await rpc("list_channels", {});
  const open = channels.filter((c) => c.pubkey === pubkey && c.state.state_name === "ChannelReady");
  if (!open.length) throw new Error("set up your wallet first");
  const room = open.reduce((m, c) => (BigInt(c.local_balance) > m ? BigInt(c.local_balance) : m), 0n); // one payment uses one channel
  const promised = Object.values(db.pots)
    .filter((p) => p.organiserPubkey === pubkey && (p.status === "open" || (p.status === "funded" && p.payout?.status !== "paid")))
    .reduce((sum, p) => sum + payoutOf(BigInt(p.amountShannon) * BigInt(p.targetCount)), 0n);
  return room > promised ? room - promised : 0n;
}

// ---------- HTTP ----------
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  // the browser Fiber node needs SharedArrayBuffer, which needs cross-origin isolation
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  next();
});
app.use((req, res, next) => (req.method === "OPTIONS" ? res.sendStatus(204) : next()));
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(400).json({ error: e.message }));

app.get("/api/config", wrap(async (_, res) => {
  const info = await rpc("node_info");
  res.json({ live: true, hubPubkey: info.pubkey, hubWs: HUB_WS, nairaPerCkb: NAIRA_PER_CKB, feeBps: FEE_BPS, topupCkb: TOPUP_CKB });
}));

app.post("/api/topup", wrap(async (req, res) => {
  const { address } = req.body;
  if (!treasury) throw new Error("top-ups disabled");
  if (!/^ckt1/.test(address)) throw new Error("testnet address required");
  if (db.topups[address]) return res.json({ txHash: db.topups[address], repeat: true });
  const txHash = await topup(address);
  db.topups[address] = txHash;
  save();
  res.json({ txHash });
}));

app.get("/api/balance/:address", wrap(async (req, res) => {
  const { script } = await ccc.Address.fromString(req.params.address, client);
  res.json({ ckb: Number(await client.getBalanceSingle(script)) / 1e8 });
}));

app.post("/api/pots", wrap(async (req, res) => {
  const { title, organiserName, organiserPubkey, amountNaira, targetCount, hours } = req.body;
  if (!title || !organiserPubkey) throw new Error("title and organiser required");
  const n = Number(targetCount), a = Number(amountNaira), h = Number(hours);
  if (!(n >= 2 && n <= 50)) throw new Error("target must be 2–50 people");
  if (!(a >= 100 && a <= 5000)) throw new Error("amount must be ₦100–₦5,000 on testnet");
  if (!(h > 0 && h <= 72)) throw new Error("deadline must be within 72 hours");
  const room = await payable(organiserPubkey);
  if (payoutOf(nairaToShannon(a) * BigInt(n)) > room) {
    const max = Math.floor((Number(room) / 1e8) * NAIRA_PER_CKB / 100) * 100;
    throw new Error(`Togeda can pay out up to ₦${max.toLocaleString("en-NG")} to you right now. Lower the amount or the number of people.`);
  }
  const id = crypto.randomBytes(4).toString("hex");
  db.pots[id] = {
    id, title: String(title).slice(0, 80), organiserName: String(organiserName || "Organiser").slice(0, 40), organiserPubkey,
    amountNaira: a, amountShannon: hex(nairaToShannon(a)), targetCount: n,
    createdAt: Date.now(), deadline: Date.now() + h * 3600_000, status: "open", pledges: [],
  };
  save();
  res.json(publicPot(db.pots[id]));
}));

app.get("/api/pots", (req, res) => {
  const pk = req.query.pubkey;
  const mine = Object.values(db.pots).filter((p) => p.organiserPubkey === pk || p.pledges.some((x) => x.pubkey === pk));
  res.json(mine.sort((a, b) => b.createdAt - a.createdAt).map(publicPot));
});

app.get("/api/pots/:id", (req, res) => {
  const p = db.pots[req.params.id];
  if (!p) return res.status(404).json({ error: "pot not found" });
  res.json(publicPot(p));
});

app.post("/api/pots/:id/join", wrap(async (req, res) => {
  const pot = db.pots[req.params.id];
  if (!pot) throw new Error("pot not found");
  if (pot.status !== "open" || pot.settling) throw new Error("this pot is closed");
  const { name, pubkey } = req.body;
  const existing = pot.pledges.find((x) => x.pubkey === pubkey && x.status !== "cancelled");
  if (existing) return res.json({ pledgeId: existing.id, invoice: existing.invoice, paymentHash: existing.paymentHash });
  const preimage = "0x" + crypto.randomBytes(32).toString("hex");
  const paymentHash = "0x" + crypto.createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex");
  // Hold must outlive the deadline: the payer's HTLC keeps the money locked until we settle or cancel.
  // Fiber rejects a final expiry under ~160 min, so hold for at least 4h (its default TLC delta).
  const holdMs = Math.min(Math.max(pot.deadline - Date.now() + 2 * 3600_000, 4 * 3600_000), 13 * 24 * 3600_000);
  const inv = await rpc("new_invoice", {
    amount: pot.amountShannon, currency: "Fibt", description: `Togeda: ${pot.title}`,
    payment_hash: paymentHash, expiry: hex(Math.ceil(holdMs / 1000)), final_expiry_delta: hex(holdMs), hash_algorithm: "sha256",
  });
  const pl = { id: crypto.randomBytes(3).toString("hex"), name: String(name || "Friend").slice(0, 40), pubkey, paymentHash, preimage,
    invoice: inv.invoice_address, status: "awaiting", joinedAt: Date.now() };
  pot.pledges.push(pl);
  save();
  res.json({ pledgeId: pl.id, invoice: pl.invoice, paymentHash });
}));

app.post("/api/pots/:id/claim", wrap(async (req, res) => {
  const pot = db.pots[req.params.id];
  if (!pot || pot.status !== "funded") throw new Error("nothing to claim");
  if (pot.payout?.status === "paid") return res.json(pot.payout);
  const { invoice, pubkey } = req.body;
  if (pubkey !== pot.organiserPubkey) throw new Error("only the organiser can claim");
  const parsed = await rpc("parse_invoice", { invoice });
  if (BigInt(parsed.invoice.amount) > BigInt(pot.payoutShannon)) throw new Error("invoice larger than payout");
  const pay = await rpc("send_payment", { invoice });
  let st = pay;
  for (let i = 0; i < 40 && !["Success", "Failed"].includes(st.status); i++) {
    await new Promise((r) => setTimeout(r, 500));
    st = await rpc("get_payment", { payment_hash: pay.payment_hash });
  }
  pot.payout = { status: st.status === "Success" ? "paid" : "failed", paymentHash: pay.payment_hash, at: Date.now(), error: st.failed_error };
  save();
  res.json(pot.payout);
}));

if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST));
  app.get(/^(?!\/api).*/, (_, res) => res.sendFile(path.join(WEB_DIST, "index.html")));
}
app.listen(PORT, () => console.log(`togeda hub on :${PORT} (fnn ${FNN_RPC}, ws ${HUB_WS})`));
