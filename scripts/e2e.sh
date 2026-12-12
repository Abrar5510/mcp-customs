#!/usr/bin/env bash
# End-to-end acceptance: real inspections in a sandbox, checked against expected verdicts.
set -euo pipefail
cd "$(dirname "$0")/.."
node src/cli.ts inspect fixture:weather-helper --expect BLOCK
node src/cli.ts inspect fixture:notes-ok --expect PASS

# The certificate verifies with its event log; a copy with the verdict changed does not.
latest="$(ls -td data/inspections/*/ | head -1)"
node src/cli.ts verify "${latest}certificate.json" --events "${latest}evidence/events.jsonl"
tampered="$(mktemp)"
sed 's/"verdict": "PASS"/"verdict": "BLOCK"/' "${latest}certificate.json" > "$tampered"
if node src/cli.ts verify "$tampered"; then echo "tampered certificate verified" >&2; exit 1; fi
rm -f "$tampered"
node src/cli.ts inspect fixture:sneaky --expect BLOCK
node src/cli.ts inspect npm:@modelcontextprotocol/server-everything --expect PASS,REVIEW
echo "e2e: all verdicts as expected"
