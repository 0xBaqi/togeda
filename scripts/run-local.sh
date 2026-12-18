#!/usr/bin/env bash
# Run Togeda locally against Nervos testnet with a real Fiber hub.
#
#   1. downloads fnn (Fiber node) v0.11.0-rc2 if missing
#   2. creates a hub key + a treasury key on first run and prints the treasury address
#   3. you fund it once from the faucet (https://faucet.nervos.org); it then funds the hub
#   4. starts the hub (fnn) and the Togeda server on http://localhost:8080
#
# Requirements: Node 20+, curl, tar, openssl. Linux x86_64 or macOS.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="$ROOT/.local"
FNN_VERSION="${FNN_VERSION:-v0.11.0-rc2}"
export FIBER_SECRET_KEY_PASSWORD="${FIBER_SECRET_KEY_PASSWORD:-togeda-local}"
mkdir -p "$RUN/hub/ckb"

# 1. fnn binary
if [ ! -x "$RUN/fnn" ]; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) ASSET="fnn_${FNN_VERSION}-x86_64-linux-portable.tar.gz" ;;
    Darwin-arm64) ASSET="fnn_${FNN_VERSION}-aarch64-darwin-portable.tar.gz" ;;
    Darwin-x86_64) ASSET="fnn_${FNN_VERSION}-x86_64-darwin-portable.tar.gz" ;;
    *) echo "unsupported platform; build fnn from https://github.com/nervosnetwork/fiber and put it at $RUN/fnn"; exit 1 ;;
  esac
  echo "downloading $ASSET"
  curl -fL "https://github.com/nervosnetwork/fiber/releases/download/${FNN_VERSION}/${ASSET}" | tar -xz -C "$RUN"
  find "$RUN" -name fnn -type f -exec mv {} "$RUN/fnn" \; 2>/dev/null || true
  chmod +x "$RUN/fnn"
fi

# 2. keys (first run only)
[ -f "$RUN/treasury.key" ] || openssl rand -hex 32 > "$RUN/treasury.key"
if [ ! -f "$RUN/hub/ckb/key" ] && [ ! -f "$RUN/hub.key.plain" ]; then
  openssl rand -hex 32 > "$RUN/hub.key.plain"
  cp "$RUN/hub.key.plain" "$RUN/hub/ckb/key"
fi
cp "$ROOT/hub/fnn/config.yml" "$RUN/hub/config.yml"

(cd "$ROOT/hub" && npm install --silent)
(cd "$ROOT/web" && npm install --silent && npx vite build >/dev/null)

addr() { node --input-type=module -e "import{ccc}from'$ROOT/hub/node_modules/@ckb-ccc/core/dist/index.mjs';const s=new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(),'0x$1');console.log(await s.getRecommendedAddress());process.exit(0)"; }
HUB_ADDR=$(addr "$(cat "$RUN/hub.key.plain")")
TREASURY_ADDR=$(addr "$(cat "$RUN/treasury.key")")
echo
echo "Claim testnet CKB once at https://faucet.nervos.org for this address:"
echo "  $TREASURY_ADDR"
echo "(each test user needs ~820 CKB; the hub $HUB_ADDR is funded from it automatically)"
echo
(cd "$ROOT/hub" && TREASURY_KEY="$(cat "$RUN/treasury.key")" node fund.mjs "$HUB_ADDR")

# 3. start hub + server
"$RUN/fnn" -c "$RUN/hub/config.yml" -d "$RUN/hub" > "$RUN/fnn.log" 2>&1 &
FNN_PID=$!
trap 'kill $FNN_PID 2>/dev/null' EXIT
sleep 5
cd "$ROOT/hub"
TREASURY_KEY="$(cat "$RUN/treasury.key")" DATA_FILE="$RUN/pots.json" WEB_DIST="$ROOT/web/dist" node server.mjs
