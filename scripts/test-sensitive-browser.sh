#!/usr/bin/env bash
# Run the real Pages Functions and both browser suites against disposable state.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# These suites must not touch any configured local or remote resources.
for file in .dev.vars .dev.vars.* .env .env.*; do
  if [[ -e "$file" && "$file" != .env.example ]]; then
    echo "Use a clean checkout without $file for the disposable Pages fixture." >&2
    exit 1
  fi
done
fixture=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kvault-sensitive.XXXXXX")
preview_pid=
cleanup() {
  local status=$?
  trap - EXIT
  if [[ "$status" != 0 && -f "$fixture/pages.log" ]]; then
    cat "$fixture/pages.log" >&2
  fi
  if [[ -n "$preview_pid" ]]; then
    kill "$preview_pid" 2>/dev/null || true
    wait "$preview_pid" 2>/dev/null || true
  fi
  rm -rf -- "$fixture"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Install only into the temp directory, using the repository lock's versions and
# integrity hashes. Canonical npm URLs avoid mirrors recorded by local npm.
node --input-type=commonjs - "$fixture" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
for (const [key, pkg] of Object.entries(lock.packages)) {
  if (!key) continue;
  const name = key.split('node_modules/').at(-1);
  if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/.test(name) ||
      !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(pkg.version) ||
      !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(pkg.integrity)) {
    throw new Error('Expected a pinned npm package and SHA-512: ' + key);
  }
  pkg.resolved = 'https://registry.npmjs.org/' + name + '/-/' +
    name.split('/').at(-1) + '-' + pkg.version + '.tgz';
}
fs.copyFileSync('package.json', path.join(dir, 'package.json'));
fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
NODE
npm ci --prefix "$fixture" --cache "$fixture/npm-cache" --registry=https://registry.npmjs.org --ignore-scripts --no-audit --no-fund

unset CLOUDFLARE_API_TOKEN CLOUDFLARE_API_KEY CLOUDFLARE_EMAIL CLOUDFLARE_ACCOUNT_ID
export WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false
export XDG_CONFIG_HOME="$fixture/config"
export KVAULT_TEST_USER=vault-test KVAULT_TEST_PASS=synthetic-site-password
port=$(node --input-type=commonjs -e '
  const server = require("node:net").createServer();
  server.listen(0, "127.0.0.1", () => { console.log(server.address().port); server.close(); });
')
origin="http://localhost:$port"
node "$fixture/node_modules/wrangler/bin/wrangler.js" pages dev ./ \
  --ip 127.0.0.1 --port "$port" --inspector-port 0 --persist-to "$fixture/state" \
  --kv img_url --d1 DB --r2 R2_BUCKET \
  --binding "BASIC_USER=$KVAULT_TEST_USER" --binding "BASIC_PASS=$KVAULT_TEST_PASS" \
  >"$fixture/pages.log" 2>&1 &
preview_pid=$!

ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if ! kill -0 "$preview_pid" 2>/dev/null; then break; fi
  if curl --fail --silent --noproxy '*' --max-time 1 "$origin/api/auth/check" >"$fixture/ready.json" &&
      node --input-type=commonjs -e '
        const auth = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
        process.exit(auth.authRequired === true && auth.authenticated === false ? 0 : 1);
      ' "$fixture/ready.json"; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "$ready" != true ]]; then
  echo 'Disposable Pages fixture did not start with the expected authentication policy.' >&2
  exit 1
fi

# CI supplies its already-installed pinned Chromium and Playwright module.
# The temp install also makes this script usable with an explicit local Chrome.
export KVAULT_PLAYWRIGHT_MODULE="${KVAULT_PLAYWRIGHT_MODULE:-$fixture/node_modules/playwright-core/index.mjs}"
KVAULT_SETUP_PREVIEW="$origin" node scripts/test-d1-setup-browser.mjs | tee "$fixture/setup.log"
grep -Fxq 'PASS: Chromium blank dual-binding login, explicit UI migration, ready file page and no legacy fallback' "$fixture/setup.log"
KVAULT_PASSKEY_PREVIEW="$origin" npm run test:passkey:browser | tee "$fixture/passkey.log"
grep -Fxq 'Local Wrangler/D1 and Chromium virtual authenticator: registration, Passkey login, step-up, revocation and password recovery passed.' "$fixture/passkey.log"
KVAULT_VAULT_PREVIEW="$origin" npm run test:vault:browser | tee "$fixture/vault.log"
grep -Fxq 'Local Pages preview: Chromium Vault sync, cloud delete, and encrypted backup recovery passed.' "$fixture/vault.log"

# Rehearse the upgrade in a separate workerd/D1/KV/R2 fixture. This uses the
# same locked Wrangler executable but cannot touch the browser fixture's state.
echo '::group::Required local Pages D1 migration rehearsal'
KVAULT_FIRST_PAINT_BROWSER=1 KVAULT_WRANGLER_CLI="$fixture/node_modules/wrangler/bin/wrangler.js" \
  node scripts/test-d1-upgrade-pages.mjs | tee "$fixture/d1.log"
grep -Fxq 'PASS: Chromium missing-bindings notice on desktop and narrow screen, no application startup' "$fixture/d1.log"
grep -Fxq 'PASS: initialized wrong D1 cannot bypass the visible maintenance marker' "$fixture/d1.log"
echo '::endgroup::'
