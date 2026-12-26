#!/usr/bin/env bash
# Builds and runs DUA Admin inside WSL.
# Copies the project from this Windows folder to ~/dua-admin (your data/ folder and .env there are kept),
# installs Node.js 22 with nvm if needed, installs packages, builds the CSS and starts the server.
# With BUILD_ONLY=1 it stops after the build.
set -e
SRC="$(pwd)"
DEST="$HOME/dua-admin"
echo "=== DUA Admin: build and run in WSL ==="
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
node_ok() { node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null; }
if ! node_ok; then
  echo "--- Installing Node.js 22 (via nvm)"
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
    . "$NVM_DIR/nvm.sh"
  fi
  nvm install 22
  nvm alias default 22
fi
echo "--- Using Node $(node -v)"

echo "--- Copying project to $DEST"
mkdir -p "$DEST"
rm -rf "$DEST/public" "$DEST/server" "$DEST/src" "$DEST/test" "$DEST/scripts"
cp -r "$SRC/public" "$SRC/server" "$SRC/src" "$SRC/test" "$SRC/scripts" "$SRC/package.json" "$SRC/package-lock.json" "$SRC/README.md" "$SRC/.env.example" "$DEST/"
# Settings written by "Share on Tailscale.bat" (address, secure cookies, proxy)
if [ -f "$SRC/tailscale.env" ]; then
  echo "--- Applying Tailscale settings"
  touch "$DEST/.env"
  while IFS='=' read -r key value || [ -n "$key" ]; do
    key="${key%$'\r'}"; value="${value%$'\r'}"
    [ -z "$key" ] && continue
    grep -v "^${key}=" "$DEST/.env" > "$DEST/.env.tmp" || true
    mv "$DEST/.env.tmp" "$DEST/.env"
    echo "${key}=${value}" >> "$DEST/.env"
  done < "$SRC/tailscale.env"
  grep '^APP_URL=' "$DEST/.env" | sed 's/^/    /'
fi

cd "$DEST"

echo "--- Installing packages"
npm install --no-audit --no-fund

echo "--- Building CSS"
npm run build:css

[ -n "${BUILD_ONLY:-}" ] && exit 0

# Stop an older copy of DUA Admin if one is still running in WSL (other apps, e.g. Ifta Admin, are left alone)
pkill -f "server/index.js --app=dua-admin" 2>/dev/null && sleep 1 || true

echo
echo "=== Starting DUA Admin at http://localhost:${PORT:-3100} ==="
[ -f "$SRC/tailscale.env" ] && echo "    Shared on your tailnet at $(grep '^APP_URL=' "$SRC/tailscale.env" | cut -d= -f2- | tr -d '\r')"
echo "    Keep this window open while you use the app. Press Ctrl+C to stop it."
echo
npm start
