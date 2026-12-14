#!/usr/bin/env bash
# REA evidence collection: inspect + screenshot each GoodNotes marketing page.
set -u
cd "$(dirname "$0")"
EA="npx -y rea-agents@6.5.0"
EP="http://127.0.0.1:9222"

run() {
  local name="$1" id="$2"
  echo "[*] $name: inspect"
  $EA inspect-web-page "$EP" "$id" --observation-ms 4000 --include-accessibility-text --json > "inspect-$name.json" 2> "inspect-$name.err" \
    || echo "inspect $name FAILED (see inspect-$name.err)"
  echo "[*] $name: screenshot"
  $EA capture-web-screenshot "$EP" "$id" --json > "shot-$name.json" 2> "shot-$name.err" \
    || echo "shot $name FAILED (see shot-$name.err)"
}

run home       87299F7F5F9EC5DF8DE1D334A66F2354
run pdf        622622ECBDEB31A9A74A30F495148619
run notebook   ADF396C74AF5672297EAF45F5A7F3D71
run whiteboard 0B6142D4E479FDEC4C404F3C85D39A73
run stylus     4D33F9DA4A4B845DADE3340A8FCF3C44
run web        DB048011B8A3BA03B483552D39F81C36

echo "COLLECT DONE"
ls -la
