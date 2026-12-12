#!/usr/bin/env bash
# End-to-end acceptance: real inspections in a sandbox, checked against expected verdicts.
set -euo pipefail
cd "$(dirname "$0")/.."
node src/cli.ts inspect fixture:weather-helper --expect BLOCK
node src/cli.ts inspect fixture:notes-ok --expect PASS
node src/cli.ts inspect fixture:sneaky --expect BLOCK
node src/cli.ts inspect npm:@modelcontextprotocol/server-everything --expect PASS,REVIEW
echo "e2e: all verdicts as expected"
