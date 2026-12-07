#!/data/data/com.termux/files/usr/bin/bash
# Termux setup for jexhost / jex-platform
# Run: bash scripts/setup-termux.sh

set -e

echo "==> Updating Termux packages..."
pkg update -y
pkg install -y nodejs git wget curl

echo "==> Node version:"
node -v
npm -v

echo "==> Installing project dependencies (this can take a few minutes)..."
# Prefer pure-JS where possible; sql.js is used as SQLite fallback (no native DB needed)
npm install --no-optional --prefer-offline || npm install

echo "==> Creating local .env from example if missing..."
if [ ! -f .env ]; then
  cp .env.example .env
  # Generate a random SESSION_SECRET
  SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
  sed -i "s/change-this-to-a-long-random-string/$SECRET/" .env
  # Default to SQLite for Termux (no DATABASE_URL)
  sed -i 's|^DATABASE_URL=.*|# DATABASE_URL=  # leave empty for local SQLite (sql.js)|' .env
  sed -i 's|^BASE_URL=.*|BASE_URL=http://localhost:3000|' .env
  echo "Created .env — edit it with your keys (Heroku, email, etc.) before production use."
else
  echo ".env already exists, leaving it alone."
fi

echo ""
echo "==> Ready!"
echo "  Development:  npm run dev"
echo "  Build:        npm run build"
echo "  Production:   npm start"
echo ""
echo "Data will be stored in a local SQLite file (sql.js) under data/ unless you set DATABASE_URL."
echo "For GitHub upload of changed files see: scripts/upload-to-github.sh"
