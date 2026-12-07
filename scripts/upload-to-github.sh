#!/data/data/com.termux/files/usr/bin/bash
# Easy upload of the changed files listed in UPLOAD-THESE-FILES.txt to GitHub.
# Usage (from project root):
#   bash scripts/upload-to-github.sh
#   bash scripts/upload-to-github.sh "your commit message"
#
# Prerequisites:
#   - git already configured (git config --global user.name / user.email)
#   - remote origin already set to your GitHub repo
#   - you have push access (SSH key or token)

set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

LIST_FILE="UPLOAD-THESE-FILES.txt"
if [ ! -f "$LIST_FILE" ]; then
  echo "ERROR: $LIST_FILE not found in project root."
  exit 1
fi

# Extract paths that are NEW or REPLACE (skip the header lines)
FILES=$(grep -E '^(NEW|REPLACE)[[:space:]]+' "$LIST_FILE" | awk '{print $2}' | tr -d '\r')

if [ -z "$FILES" ]; then
  echo "No NEW/REPLACE entries found in $LIST_FILE"
  exit 1
fi

echo "==> Files to stage from $LIST_FILE:"
echo "$FILES" | sed 's/^/  - /'

MISSING=0
for f in $FILES; do
  if [ ! -e "$f" ]; then
    echo "WARNING: missing file: $f"
    MISSING=1
  fi
done
if [ "$MISSING" -eq 1 ]; then
  echo "Some files are missing. Aborting."
  exit 1
fi

# Quick check that config.ts does not still contain live secret patterns
if grep -qE "sk_live_|GOCSPX-|xkeysib-|HRKU-[A-Za-z0-9]" src/config.ts 2>/dev/null; then
  echo ""
  echo "ERROR: src/config.ts still looks like it contains real secrets."
  echo "GitHub will block the push. Blank the secret values first."
  exit 1
fi

echo ""
echo "==> Staging files..."
git add $FILES

if git diff --cached --quiet; then
  echo "Nothing to commit (working tree clean for these files)."
  exit 0
fi

MSG="${1:-Remove secrets from config + Termux helpers + updates}"
echo "==> Committing: $MSG"
git commit -m "$MSG"

echo "==> Pushing to origin..."
BRANCH=$(git rev-parse --abbrev-ref HEAD)

if ! git push -u origin "$BRANCH"; then
  echo ""
  echo "Push failed. Common causes:"
  echo "  1. GitHub secret scanning still sees secrets in OLD commits."
  echo "     → Open the 'allow the secret' URL shown in the error, OR"
  echo "     → Rewrite history so the secrets never existed (advanced)."
  echo "  2. Auth / permission problem (token/SSH key)."
  echo ""
  echo "After allowing or rewriting, run this script again."
  exit 1
fi

echo ""
echo "Done. Files uploaded to GitHub on branch: $BRANCH"
echo "Set your real secrets as Environment Variables on Railway/Render."
