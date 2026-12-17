// Talks to the Togeda hub. If the hub can't be reached, falls back to a clearly
// labelled DEMO mode that simulates the same flow in this browser (no real payments).
const BASE = import.meta.env.VITE_API || "";

async function call(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: { "content-type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

export const live = {
  config: () => call("/api/config"),
  topup: (address) => call("/api/topup", { method: "POST", body: { address } }),
  balance: (address) => call(`/api/balance/${address}`),
  createPot: (p) => call("/api/pots", { method: "POST", body: p }),
  myPots: (pubkey) => call(`/api/pots?pubkey=${pubkey}`),
  pot: (id) => call(`/api/pots/${id}`),
  join: (id, name, pubkey) => call(`/api/pots/${id}/join`, { method: "POST", body: { name, pubkey } }),
  claim: (id, invoice, pubkey) => call(`/api/pots/${id}/claim`, { method: "POST", body: { invoice, pubkey } }),
};

// ---------------- DEMO (simulated) ----------------
const DKEY = "togeda.demo.v1";
const dload = () => JSON.parse(localStorage.getItem(DKEY) || '{"pots":{}}');
const dsave = (d) => localStorage.setItem(DKEY, JSON.stringify(d));
const rid = () => Math.random().toString(16).slice(2, 10);
const NAMES = ["Tolu", "Chiamaka", "Ife", "Dayo", "Bisi", "Emeka", "Zainab", "Kunle", "Amaka", "Seyi"];

function demoTick(p) {
  if (p.status !== "open") return p;
  const held = p.pledges.filter((x) => x.status === "held");
  if (held.length >= p.targetCount) {
    held.forEach((x) => (x.status = "settled"));
    const total = p.amountNaira * held.length;
    p.payoutNaira = Math.round(total * 0.99);
    p.status = "funded";
    p.closedAt = Date.now();
  } else if (Date.now() > p.deadline) {
    p.pledges.forEach((x) => (x.status = "cancelled"));
    p.status = "failed";
    p.closedAt = Date.now();
  }
  p.heldCount = p.pledges.filter((x) => x.status === "held" || x.status === "settled").length;
  return p;
}

export const demo = {
  config: async () => ({ live: false, nairaPerCkb: 25, feeBps: 100 }),
  createPot: async ({ title, organiserName, organiserPubkey, amountNaira, targetCount, hours }) => {
    const d = dload();
    const id = rid();
    d.pots[id] = demoTick({ id, title, organiserName, organiserPubkey, amountNaira: +amountNaira, targetCount: +targetCount,
      createdAt: Date.now(), deadline: Date.now() + hours * 3600_000, status: "open", pledges: [] });
    dsave(d);
    return d.pots[id];
  },
  myPots: async (pubkey) => Object.values(dload().pots).filter((p) => p.organiserPubkey === pubkey || p.pledges.some((x) => x.pubkey === pubkey)).sort((a, b) => b.createdAt - a.createdAt),
  pot: async (id) => {
    const d = dload();
    if (!d.pots[id]) throw new Error("pot not found");
    demoTick(d.pots[id]);
    dsave(d);
    return d.pots[id];
  },
  join: async (id, name, pubkey) => {
    const d = dload();
    const p = d.pots[id];
    if (p.status !== "open") throw new Error("this pot is closed");
    if (!p.pledges.some((x) => x.pubkey === pubkey)) p.pledges.push({ id: rid(), name, pubkey, status: "held", joinedAt: Date.now() });
    demoTick(p);
    dsave(d);
    return { pledgeId: "demo" };
  },
  simulateFriend: async (id) => {
    const d = dload();
    const p = d.pots[id];
    if (p.status !== "open") return;
    const used = new Set(p.pledges.map((x) => x.name));
    const name = NAMES.find((n) => !used.has(n)) || "Friend " + (p.pledges.length + 1);
    p.pledges.push({ id: rid(), name, pubkey: "demo-" + rid(), status: "held", joinedAt: Date.now() });
    demoTick(p);
    dsave(d);
  },
  expire: async (id) => {
    const d = dload();
    d.pots[id].deadline = Date.now() - 1;
    demoTick(d.pots[id]);
    dsave(d);
  },
  claim: async (id) => {
    const d = dload();
    d.pots[id].payout = { status: "paid", at: Date.now() };
    dsave(d);
    return d.pots[id].payout;
  },
};

export async function connect() {
  try {
    const cfg = await live.config();
    return { api: live, cfg };
  } catch {
    return { api: demo, cfg: await demo.config() };
  }
}
