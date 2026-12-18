// Funds the hub from the treasury, so only the treasury needs a faucet claim.
// Sends many separate coins: the hub spends one per channel it accepts, and with a
// single big coin two users setting up at the same time would collide on it.
// usage: TREASURY_KEY=... node fund.mjs <hub address>
import { ccc } from "@ckb-ccc/core";

const COIN_CKB = 1250, MAX_COINS = 20, HUB_ENOUGH_CKB = 5000, MIN_TREASURY_CKB = 9000;
const client = new ccc.ClientPublicTestnet();
const treasury = new ccc.SignerCkbPrivateKey(client, "0x" + process.env.TREASURY_KEY.replace(/^0x/, ""));
const { script: hub } = await ccc.Address.fromString(process.argv[2], client);
const { script: own } = await treasury.getRecommendedAddressObj();
const ckb = async (script) => Number(await client.getBalanceSingle(script)) / 1e8;

if ((await ckb(hub)) >= HUB_ENOUGH_CKB && !process.env.FORCE) {
  console.log("hub already funded");
  process.exit(0);
}
let have = await ckb(own);
if (have < MIN_TREASURY_CKB) console.log(`waiting for the faucet (treasury has ${have} CKB, needs ${MIN_TREASURY_CKB})…`);
while (have < MIN_TREASURY_CKB) {
  await new Promise((r) => setTimeout(r, 8000));
  have = await ckb(own).catch(() => 0);
}
// at most 60% to the hub; the rest pays for user top-ups
const coins = Math.min(MAX_COINS, Math.floor((have * 0.6) / COIN_CKB));
const tx = ccc.Transaction.from({ outputs: Array.from({ length: coins }, () => ({ lock: hub })), outputsData: [] });
for (const o of tx.outputs) o.capacity = ccc.fixedPointFrom(String(COIN_CKB));
await tx.completeInputsByCapacity(treasury);
await tx.completeFeeBy(treasury, 1000);
const hash = await treasury.sendTransaction(tx);
console.log(`sending the hub ${coins} × ${COIN_CKB} CKB: ${hash}`);
await client.waitTransaction(hash, 1, 180_000);
console.log("hub funded");
process.exit(0);
