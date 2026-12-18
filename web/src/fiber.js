// The user's own Fiber node, running in this browser tab (WASM, state in IndexedDB).
// Keys stay in this browser. Testnet only.
// Heavy modules (WASM node ~8 MB gzipped, CKB SDK) load only when a wallet is needed.
const fiberMod = () => import("@nervosnetwork/fiber-js");
const yamlMod = () => import("yaml");
const cccMod = () => import("@ckb-ccc/core");
const rand32 = () => crypto.getRandomValues(new Uint8Array(32));

const KEY = "togeda.wallet.v1";
const toHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
export const shannonToCkb = (h) => Number(BigInt(h)) / 1e8;

export function loadWallet() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "null");
  } catch {
    return null;
  }
}
export function saveWallet(w) {
  localStorage.setItem(KEY, JSON.stringify(w));
}

export async function createWallet(name) {
  const { ccc } = await cccMod();
  const w = { name, fiberKey: toHex(rand32()), ckbKey: toHex(rand32()) };
  const signer = new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), "0x" + w.ckbKey);
  w.address = await signer.getRecommendedAddress();
  saveWallet(w);
  return w;
}

let node = null;
let starting = null;
export function startNode(w) {
  if (node) return Promise.resolve(node);
  if (starting) return starting;
  starting = (async () => {
    const [{ Fiber }, { parseDocument }] = await Promise.all([fiberMod(), yamlMod()]);
    const fiber = new Fiber();
    const config = parseDocument(fiber.getDefaultConfig("testnet", "https://testnet.ckbapp.dev/"), { schema: "failsafe" });
    config.setIn(["fiber", "listening_addr"], "/ip4/127.0.0.1/tcp/8228");
    config.setIn(["fiber", "announce_listening_addr"], "false");
    config.setIn(["fiber", "bootnode_addrs"], []); // we only need our hub
    await fiber.start(config.toString({ lineWidth: 0 }), fromHex(w.fiberKey), fromHex(w.ckbKey), undefined, "warn", "/togeda");
    node = fiber;
    w.pubkey = (await fiber.nodeInfo()).pubkey;
    saveWallet(w);
    return fiber;
  })();
  return starting;
}

export async function connectHub(hubWs) {
  try {
    await node.connectPeer({ address: hubWs });
  } catch (e) {
    if (!/already/i.test(String(e))) throw e;
  }
}

export async function hubChannel(hubPubkey) {
  const { channels } = await node.listChannels({ pubkey: hubPubkey });
  return channels.find((c) => c.state.state_name !== "Closed") || null;
}

// All usable channels with the hub: the user's own, plus any opened to pay out their pots.
export async function readyChannels(hubPubkey) {
  const { channels } = await node.listChannels({ pubkey: hubPubkey });
  return channels.filter((c) => c.state.state_name === "ChannelReady");
}

export async function openHubChannel(hubPubkey, ckb) {
  return node.openChannel({ pubkey: hubPubkey, funding_amount: "0x" + BigInt(Math.round(ckb * 1e8)).toString(16), public: true });
}

// sendPayment returns before the payment has found its way. A held payment stays "Inflight",
// so watch it for a few seconds and send it again if it fails (e.g. just after a reload,
// while the channel is still reconnecting).
export async function pay(invoice) {
  let why = "";
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2500));
    try {
      const { payment_hash } = await node.sendPayment({ invoice });
      let p;
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        p = await node.getPayment({ payment_hash });
        if (p.status === "Failed") break;
      }
      if (p.status !== "Failed") return p;
      why = p.failed_error || "payment failed";
    } catch (e) {
      why = String(e.message || e);
      if (/already|exist|inflight/i.test(why)) return;
    }
    console.warn("payment attempt", attempt + 1, why);
  }
  throw new Error(`The payment didn't go through, so nothing was held. Try again. (${why})`);
}
export async function paymentStatus(paymentHash) {
  return (await node.getPayment({ payment_hash: paymentHash })).status;
}

export async function makeInvoice(shannonHex, description) {
  const pre = new Uint8Array(32);
  crypto.getRandomValues(pre);
  const res = await node.newInvoice({
    amount: shannonHex,
    currency: "Fibt",
    description,
    payment_preimage: "0x" + toHex(pre),
    expiry: "0xe10",
    hash_algorithm: "sha256",
  });
  return res.invoice_address;
}
