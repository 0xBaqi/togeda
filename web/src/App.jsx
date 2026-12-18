import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { connect } from "./api.js";
import * as F from "./fiber.js";

const naira = (n) => "₦" + Math.round(n).toLocaleString("en-NG");
const CHANNEL_CKB = 500;
const path = () => window.location.pathname;
const go = (p) => {
  window.history.pushState({}, "", p);
  window.dispatchEvent(new Event("popstate"));
};

function Logo({ size = 28 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="12" cy="16" r="8" fill="none" stroke="var(--accent)" strokeWidth="3.2" />
      <circle cx="20" cy="16" r="8" fill="none" stroke="var(--ink)" strokeWidth="3.2" />
    </svg>
  );
}

function useCountdown(deadline) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const ms = Math.max(0, deadline - now);
  const h = Math.floor(ms / 3600_000), m = Math.floor((ms % 3600_000) / 60_000), s = Math.floor((ms % 60_000) / 1000);
  return ms === 0 ? "closed" : h > 0 ? `${h}h ${m}m left` : `${m}m ${s}s left`;
}

// ---------------- wallet ----------------
function useWallet(ctx) {
  const [w, setW] = useState(null);
  const [status, setStatus] = useState("loading"); // loading | none | starting | opening | ready | needs-channel
  const [held, setHeld] = useState(0); // naira locked in pending pledges
  const [balance, setBalance] = useState(null); // naira
  const rate = ctx?.cfg.nairaPerCkb ?? 25;

  const refresh = useCallback(async () => {
    if (!ctx || !w) return "none";
    if (!ctx.cfg.live) {
      setBalance(10000);
      return "ready";
    }
    const ch = await F.hubChannel(ctx.cfg.hubPubkey).catch(() => null);
    const ready = await F.readyChannels(ctx.cfg.hubPubkey).catch(() => []);
    const st = ready.length ? "ready" : ch ? "opening" : "needs-channel";
    if (st === "ready") {
      // local_balance still counts money sitting in held (offered) payments; show it separately
      const sum = (k) => ready.reduce((m, c) => m + (c[k] ? F.shannonToCkb(c[k]) * rate : 0), 0);
      const off = sum("offered_tlc_balance");
      setHeld(off);
      setBalance(sum("local_balance") - off);
    }
    setStatus(st);
    return st;
  }, [ctx, w, rate]);

  // Right after a page load the node is still reloading its channels; wait for it
  // instead of sending a returning user back through setup.
  const ensureReady = useCallback(async () => {
    if (!ctx || !w) return false;
    if (ctx.cfg.live) await F.startNode(w).then(() => F.connectHub(ctx.cfg.hubWs)).catch(() => {});
    for (let i = 0; i < 20; i++) {
      if ((await refresh()) === "ready") return true;
      await new Promise((r) => setTimeout(r, 1500));
    }
    return false;
  }, [ctx, w, refresh]);

  useEffect(() => {
    if (!ctx) return;
    const saved = F.loadWallet();
    if (!saved) return setStatus("none");
    if (!ctx.cfg.live) {
      setW({ ...saved, pubkey: saved.pubkey || "demo-me-" + saved.name });
      setStatus("ready");
      setBalance(10000);
      return;
    }
    setW(saved);
    setStatus("starting");
    F.startNode(saved)
      .then(() => F.connectHub(ctx.cfg.hubWs))
      .then(() => setW(F.loadWallet()))
      .catch((e) => {
        console.error(e);
        setStatus("needs-channel");
      });
  }, [ctx]);

  useEffect(() => {
    if (!w || status === "none" || status === "loading") return;
    refresh();
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [w, status === "none", refresh]);

  return { w, setW, status, setStatus, balance, held, refresh, ensureReady };
}

function WalletSetup({ ctx, wallet, onDone, onClose }) {
  const [name, setName] = useState(F.loadWallet()?.name || "");
  const [step, setStep] = useState(-1);
  const [err, setErr] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const live = ctx.cfg.live;
  const steps = live
    ? ["Creating your wallet on this phone", `Adding ${naira((CHANNEL_CKB - 100) * ctx.cfg.nairaPerCkb)} test money`, "Connecting to Togeda", "Opening your payment line (about 1–2 min)"]
    : ["Creating your demo wallet"];

  useEffect(() => {
    if (step < 0 || step >= steps.length) return;
    const t0 = Date.now();
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(t);
  }, [step]);

  async function run() {
    setErr("");
    try {
      if (!live) {
        setStep(0);
        const w = { name, pubkey: "demo-me-" + Math.random().toString(16).slice(2, 8) };
        F.saveWallet(w);
        wallet.setW(w);
        await new Promise((r) => setTimeout(r, 700));
        wallet.setStatus("ready");
        return onDone();
      }
      setStep(0);
      let w = F.loadWallet();
      if (!w) w = await F.createWallet(name);
      else if (name && w.name !== name) F.saveWallet((w = { ...w, name }));
      await F.startNode(w);
      w = F.loadWallet();
      wallet.setW(w);
      if (await F.hubChannel(ctx.cfg.hubPubkey).catch(() => null)) {
        setStep(3);
      } else {
        setStep(1);
        await ctx.api.topup(w.address);
        for (let i = 0; i < 60; i++) {
          const { ckb } = await ctx.api.balance(w.address);
          if (ckb >= CHANNEL_CKB + 50) break;
          await new Promise((r) => setTimeout(r, 4000));
        }
        setStep(2);
        await F.connectHub(ctx.cfg.hubWs);
        await new Promise((r) => setTimeout(r, 1500));
        setStep(3);
        await F.openHubChannel(ctx.cfg.hubPubkey, CHANNEL_CKB);
      }
      // Wait for the channel. If the open was dropped (e.g. the hub's coins were busy
      // with another user's channel), open it again.
      let missing = 0;
      for (let i = 0; i < 160; i++) {
        const ch = await F.hubChannel(ctx.cfg.hubPubkey).catch(() => null);
        if (ch?.state.state_name === "ChannelReady") break;
        missing = ch ? 0 : missing + 1;
        if (missing >= 8) {
          missing = 0;
          await F.connectHub(ctx.cfg.hubWs).catch(() => {});
          await F.openHubChannel(ctx.cfg.hubPubkey, CHANNEL_CKB).catch((e) => console.warn("reopen", e));
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      if ((await F.hubChannel(ctx.cfg.hubPubkey))?.state.state_name !== "ChannelReady") throw new Error("Payment line didn't open in time.");
      wallet.setStatus("ready");
      await wallet.refresh();
      setStep(steps.length);
      onDone();
    } catch (e) {
      console.error(e);
      setErr(String(e.message || e));
    }
  }

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Set up your Togeda wallet</h2>
        <p className="muted">One-time setup. Your wallet lives in this browser — no app, no seed phrase to copy.</p>
        {step < 0 && (
          <>
            <label>Your name (so the group knows it's you)</label>
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Baqi" />
            <button className="btn" disabled={!name.trim()} onClick={run}>Set up wallet</button>
          </>
        )}
        {step >= 0 && (
          <ol className="steps">
            {steps.map((s, i) => (
              <li key={i} className={i < step ? "done" : i === step ? "now" : ""}>
                <span className="dot">{i < step ? "✓" : i + 1}</span>
                <span>{s}{i === step && step < steps.length ? <em> · {elapsed}s</em> : null}</span>
              </li>
            ))}
          </ol>
        )}
        {live && step >= 0 && <p className="fine">Testnet: the "test money" stands in for a naira deposit. Under the hood it's testnet CKB on Nervos, and your payment line is a Fiber channel.</p>}
        {err && (
          <p className="error">
            {err} <button className="link" onClick={run}>Try again</button>
          </p>
        )}
      </div>
    </div>
  );
}

// ---------------- pages ----------------
function Home({ ctx, wallet, needWallet }) {
  const [form, setForm] = useState({ title: "", amountNaira: 2000, targetCount: 5, hours: 24 });
  const [mine, setMine] = useState([]);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!wallet.w?.pubkey) return;
    const load = () => ctx.api.myPots(wallet.w.pubkey).then(setMine).catch(() => {});
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [wallet.w?.pubkey]);

  async function create(e) {
    e.preventDefault();
    if (!wallet.w?.pubkey) return needWallet();
    if (wallet.status !== "ready" && !(await wallet.ensureReady())) return needWallet();
    setBusy(true);
    setErr("");
    try {
      const p = await ctx.api.createPot({ ...form, organiserName: wallet.w.name, organiserPubkey: wallet.w.pubkey });
      go(`/p/${p.id}`);
    } catch (e) {
      setErr(e.message);
    }
    setBusy(false);
  }

  return (
    <main className="home">
      <section className="hero">
        <h1>Nobody pays until <span className="accent">everybody</span> pays.</h1>
        <p className="lead">
          Collecting for handouts, a trip or a group order? Everyone's money is <b>held</b>, not sent. Hit the target and it all goes through at
          once. Miss the deadline and nobody is charged — no refunds to chase.
        </p>
        <ol className="how">
          <li><b>Start a pot</b><span>Set the amount, how many people, and a deadline.</span></li>
          <li><b>Share the link</b><span>Each person joins and their money is held.</span></li>
          <li><b>All or nothing</b><span>Target hit → everyone pays together. Missed → everyone keeps their money.</span></li>
        </ol>
      </section>
      <section className="panel">
        <form className="card" onSubmit={create}>
          <h2>Start a pot</h2>
          <label>What's it for?</label>
          <input required value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="CVE 411 handouts" />
          <div className="row">
            <div>
              <label>Each person pays</label>
              <div className="prefix"><span>₦</span><input type="number" min="100" max="5000" step="50" value={form.amountNaira} onChange={(e) => setForm({ ...form, amountNaira: e.target.value })} /></div>
            </div>
            <div>
              <label>People needed</label>
              <input type="number" min="2" max="100" value={form.targetCount} onChange={(e) => setForm({ ...form, targetCount: e.target.value })} />
            </div>
          </div>
          <label>Deadline</label>
          <div className="chips">
            {[[0.25, "15 min"], [1, "1 hour"], [24, "24 hours"], [48, "2 days"]].map(([h, l]) => (
              <button type="button" key={h} className={"chip" + (form.hours === h ? " on" : "")} onClick={() => setForm({ ...form, hours: h })}>{l}</button>
            ))}
          </div>
          <div className="total">Target: <b>{naira(form.amountNaira * form.targetCount)}</b></div>
          <button className="btn" disabled={busy}>{wallet.status === "ready" ? (busy ? "Creating…" : "Create pot") : "Set up wallet to start"}</button>
          {err && <p className="error">{err}</p>}
        </form>
        {mine.length > 0 && (
          <div className="card">
            <h2>Your pots</h2>
            <ul className="potlist">
              {mine.map((p) => (
                <li key={p.id} onClick={() => go(`/p/${p.id}`)}>
                  <span>{p.title}</span>
                  <span className={"tag " + p.status}>{p.status === "open" ? `${p.heldCount}/${p.targetCount}` : p.status === "funded" ? "Paid" : "Not charged"}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </main>
  );
}

function Ring({ value, total }) {
  const r = 70, c = 2 * Math.PI * r, f = Math.min(1, total ? value / total : 0);
  return (
    <svg viewBox="0 0 180 180" className="ring">
      <circle cx="90" cy="90" r={r} className="track" />
      <circle cx="90" cy="90" r={r} className="fill" strokeDasharray={c} strokeDashoffset={c * (1 - f)} />
      <text x="90" y="86" textAnchor="middle" className="big">{value}/{total}</text>
      <text x="90" y="112" textAnchor="middle" className="small">people in</text>
    </svg>
  );
}

function PotPage({ id, ctx, wallet, needWallet }) {
  const [pot, setPot] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [copied, setCopied] = useState(false);
  const left = useCountdown(pot?.deadline ?? 0);

  const load = useCallback(() => ctx.api.pot(id).then(setPot).catch((e) => setErr(e.message)), [id, ctx]);
  useEffect(() => {
    load();
    const t = setInterval(load, 2500);
    return () => clearInterval(t);
  }, [load]);

  if (!pot) return <main className="center">{err ? <p className="error">{err}</p> : <p className="muted">Loading pot…</p>}</main>;

  const me = wallet.w?.pubkey;
  const connecting = wallet.status === "loading" || (!!wallet.w && wallet.status !== "ready" && wallet.status !== "none");
  const myPledge = pot.pledges.find((x) => x.pubkey === me && x.status !== "cancelled") || pot.pledges.find((x) => x.pubkey === me);
  const isOrganiser = me && me === pot.organiserPubkey;
  const total = pot.amountNaira * pot.targetCount;
  const link = window.location.origin + `/p/${pot.id}`;
  const payoutNaira = pot.payoutNaira ?? (pot.payoutShannon ? F.shannonToCkb(pot.payoutShannon) * ctx.cfg.nairaPerCkb : 0);

  async function join() {
    if (!wallet.w) return needWallet();
    if (wallet.status !== "ready") {
      setBusy("join");
      const ok = await wallet.ensureReady();
      setBusy("");
      if (!ok) return needWallet();
    }
    setBusy("join");
    setErr("");
    try {
      const j = await ctx.api.join(pot.id, wallet.w.name, wallet.w.pubkey);
      if (ctx.cfg.live) await F.pay(j.invoice);
      await load();
    } catch (e) {
      setErr(e.message);
    }
    setBusy("");
  }
  async function claim() {
    setBusy("claim");
    setErr("");
    try {
      const inv = ctx.cfg.live ? await F.makeInvoice(pot.payoutShannon, `Togeda payout: ${pot.title}`) : null;
      await ctx.api.claim(pot.id, inv, wallet.w.pubkey);
      await load();
      wallet.refresh();
    } catch (e) {
      setErr(e.message);
    }
    setBusy("");
  }
  function share() {
    navigator.clipboard?.writeText(link);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  const wa = `https://wa.me/?text=${encodeURIComponent(`Join "${pot.title}" on Togeda — ${naira(pot.amountNaira)} each. Your money is only taken if all ${pot.targetCount} of us join by the deadline: ${link}`)}`;

  return (
    <main className="pot">
      <section className="card potmain">
        <div className="pothead">
          <div>
            <p className="muted small">Organised by {pot.organiserName}</p>
            <h1>{pot.title}</h1>
          </div>
          <span className={"tag big " + pot.status}>{pot.status === "open" ? left : pot.status === "funded" ? "Target hit" : "Target missed"}</span>
        </div>
        <div className="potbody">
          <Ring value={pot.heldCount} total={pot.targetCount} />
          <div className="facts">
            <div><span className="muted">Each person</span><b>{naira(pot.amountNaira)}</b></div>
            <div><span className="muted">Target</span><b>{naira(total)}</b></div>
            <div><span className="muted">Held so far</span><b>{naira(pot.heldCount * pot.amountNaira)}</b></div>
          </div>
        </div>

        {pot.status === "open" && (
          <div className="action">
            {!myPledge || myPledge.status === "cancelled" ? (
              <button className="btn big join" onClick={join} disabled={!!busy || connecting}>
                {connecting ? "Connecting your wallet…" : busy === "join" ? "Holding your money…" : `Join with ${naira(pot.amountNaira)}`}
              </button>
            ) : myPledge.status === "awaiting" ? (
              <p className="note">⏳ {busy === "join" ? `Locking your ${naira(pot.amountNaira)}…` : <>Your {naira(pot.amountNaira)} isn't held yet. <button className="link" onClick={join}>Try again</button></>}</p>
            ) : pot.heldCount >= pot.targetCount ? (
              <p className="note ok">🔒 Everyone's in. Getting {pot.organiserName}'s payout ready, then all {pot.targetCount} payments go through together.</p>
            ) : (
              <p className="note ok">🔒 Your {naira(pot.amountNaira)} is held. You'll only be charged if {pot.targetCount - pot.heldCount} more {pot.targetCount - pot.heldCount === 1 ? "person joins" : "people join"} in time.</p>
            )}
            <div className="sharebar">
              <button className="btn ghost" onClick={share}>{copied ? "Link copied ✓" : "Copy link"}</button>
              <a className="btn ghost" href={wa} target="_blank" rel="noreferrer">Share on WhatsApp</a>
            </div>
            {!ctx.cfg.live && (
              <div className="demo-tools">
                <span>Demo controls:</span>
                <button className="link" onClick={() => ctx.api.simulateFriend(pot.id).then(load)}>+ a friend joins</button>
                <button className="link" onClick={() => ctx.api.expire(pot.id).then(load)}>skip to deadline</button>
              </div>
            )}
          </div>
        )}
        {pot.status === "funded" && (
          <div className="action">
            <p className="note ok">✅ Everyone joined. All {pot.targetCount} payments went through together — {naira(pot.amountNaira * pot.targetCount)} collected.</p>
            {isOrganiser && (pot.payout?.status === "paid" ? (
              <p className="note ok">💸 {naira(payoutNaira)} sent to your wallet (after Togeda's 1% fee).</p>
            ) : (
              <button className="btn big claim" onClick={claim} disabled={!!busy || connecting}>{busy === "claim" ? "Receiving…" : `Receive ${naira(payoutNaira)}`}</button>
            ))}
          </div>
        )}
        {pot.status === "failed" && (
          <div className="action">
            <p className="note">↩️ The deadline passed with {pot.pledges.filter((x) => x.status === "cancelled").length} of {pot.targetCount}. Every hold was released — nobody was charged.</p>
          </div>
        )}
        {err && <p className="error">{err}</p>}
      </section>

      <div className="side">
      <section className="card members">
        <h2>Who's in</h2>
        {pot.pledges.length === 0 && <p className="muted">No one yet. Share the link to get started.</p>}
        <ul>
          {pot.pledges.map((x) => (
            <li key={x.id}>
              <span className="avatar">{x.name.slice(0, 1).toUpperCase()}</span>
              <span className="who">{x.name}{x.pubkey === me ? " (you)" : ""}</span>
              <span className={"tag " + x.status}>{{ awaiting: "Locking…", held: "Held 🔒", settled: "Paid ✓", cancelled: "Not charged" }[x.status]}</span>
            </li>
          ))}
          {pot.status === "open" &&
            Array.from({ length: Math.max(0, pot.targetCount - pot.pledges.filter((x) => x.status !== "cancelled").length) }).map((_, i) => (
              <li key={"e" + i} className="empty"><span className="avatar">?</span><span className="who muted">Waiting for someone…</span></li>
            ))}
        </ul>
        <p className="fine">
          {ctx.cfg.live
            ? "Live on Nervos testnet: each “held” payment is a real Fiber hold invoice. Togeda's hub releases them all together, or cancels them all."
            : "Demo mode: payments are simulated in this browser."}
        </p>
      </section>
      <section className="card rules">
        <h2>How this pot works</h2>
        <ul>
          <li><b>Joining holds your money.</b> It leaves your balance but doesn't reach {pot.organiserName} yet.</li>
          <li><b>{pot.targetCount} people by the deadline</b> → every hold goes through at the same moment.</li>
          <li><b>Fewer than {pot.targetCount}</b> → every hold is released. Nobody is charged, nothing to refund.</li>
          <li><b>Togeda takes 1%</b> of a pot that succeeds, nothing from one that doesn't.</li>
        </ul>
      </section>
      </div>
    </main>
  );
}

export default function App() {
  const [ctx, setCtx] = useState(null);
  const [route, setRoute] = useState(path());
  const [setup, setSetup] = useState(false);
  const wallet = useWallet(ctx);

  useEffect(() => {
    connect().then(setCtx);
    const on = () => setRoute(path());
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);

  if (!ctx) return <div className="boot"><Logo size={56} /></div>;
  const potId = route.match(/^\/p\/([a-z0-9]+)/)?.[1];
  const needWallet = () => setSetup(true);

  return (
    <div className="app">
      <header>
        <a className="brand" href="/" onClick={(e) => { e.preventDefault(); go("/"); }}>
          <Logo /> <span>togeda</span>
        </a>
        <div className="right">
          <span className={"mode " + (ctx.cfg.live ? "live" : "demo")}>{ctx.cfg.live ? "Live · testnet" : "Demo mode"}</span>
          {wallet.status === "loading" ? (
            <span className="wallet muted">…</span>
          ) : wallet.status === "none" ? (
            <button className="btn small" onClick={needWallet}>Set up wallet</button>
          ) : wallet.status === "ready" ? (
            <span className="wallet">
              {wallet.w?.name} · {wallet.balance == null ? "…" : naira(wallet.balance)}
              {wallet.held > 0 && <em className="heldchip"> +{naira(wallet.held)} held</em>}
            </span>
          ) : wallet.status === "needs-channel" ? (
            <button className="btn small" onClick={needWallet}>Finish setup</button>
          ) : (
            <span className="wallet muted">Connecting…</span>
          )}
        </div>
      </header>
      {potId ? <PotPage id={potId} ctx={ctx} wallet={wallet} needWallet={needWallet} /> : <Home ctx={ctx} wallet={wallet} needWallet={needWallet} />}
      {setup && <WalletSetup ctx={ctx} wallet={wallet} onDone={() => setSetup(false)} onClose={() => setSetup(false)} />}
    </div>
  );
}
