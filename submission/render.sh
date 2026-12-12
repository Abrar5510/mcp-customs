#!/usr/bin/env bash
# Renders slides.pdf and cover.png from deck.html and cover.html with headless Chromium.
# LIVE_URL=https://… REPO_URL=https://github.com/… bash submission/render.sh
set -euo pipefail
cd "$(dirname "$0")"
CHROME="${CHROME:-$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell 2>/dev/null | tail -1)}"
[ -x "$CHROME" ] || { echo "set CHROME to a Chromium or chrome-headless-shell binary" >&2; exit 1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
cp -R img "$tmp/"
sed -e "s|{{LIVE_URL}}|${LIVE_URL:-link on the submission page}|" -e "s|{{REPO_URL}}|${REPO_URL:-link on the submission page}|" deck.html > "$tmp/deck.html"
cp cover.html "$tmp/cover.html"
"$CHROME" --headless --no-pdf-header-footer --virtual-time-budget=3000 --print-to-pdf="$PWD/slides.pdf" "file://$tmp/deck.html" 2>/dev/null
"$CHROME" --headless --hide-scrollbars --window-size=1920,1080 --virtual-time-budget=3000 --screenshot="$PWD/cover.png" "file://$tmp/cover.html" 2>/dev/null
echo "slides.pdf and cover.png written"
