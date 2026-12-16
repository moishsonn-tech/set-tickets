#!/usr/bin/env bash
# Temporary: also serve the SET site at https://desk.singentertainment.net/tickets/ (the SING Event Desk's GitHub Pages repo).
# Copies frontend/ into ~/sing-event-desk/tickets/, commits and pushes there. Run after deploy/publish.sh.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)/frontend"
DESK="${DESK_REPO:-$HOME/sing-event-desk}"
cd "$DESK"
git pull -q --ff-only origin main
mkdir -p tickets
rsync -a --delete "$SRC/" tickets/
git add tickets
if git diff --cached --quiet; then echo "desk /tickets already up to date"; exit 0; fi
git commit -q -m "Update SET ticket site at /tickets ($(cd "$SRC" && git rev-parse --short HEAD))"
GH_TOKEN=$(gh auth token -u moishsonn-tech) git -c credential.helper= -c "credential.helper=!f(){ echo username=x-access-token; echo password=\$GH_TOKEN; };f" push -q origin main
echo "Published → https://desk.singentertainment.net/tickets/ (live in ~1 minute)"
