#!/usr/bin/env bash
# Learned read-ahead (docs/read-ahead.md) on spec files its rules were not learned from:
#
#   bash ports/drive-read-ahead.sh keycloak      (ROUNDS=2, about 65 min each)
#   bash ports/drive-read-ahead.sh inventree     (about 60 min each)
#
#   baseline   stock build
#   fetch      ported build, nothing migrates
#   profile    ported build, chains migrate on drive-full.sh's locked profile (Keycloak only)
#   *-ahead    the same with read-ahead
#
# ports/<app>/results/read-ahead/ holds held-out.txt, the spec files to run, and rules.json,
# learned from the others: without it they are recorded first (15 to 25 min). Each run adds
# its rows, its I/O intervals and, for the -ahead arms, a line in early.txt. The arms of a
# round run back to back; the first one rotates. Finished runs are skipped, so after a
# restart the same command continues.
set -uo pipefail
cd "$(dirname "$0")/.."
exec 9> /tmp/tierless-read-ahead.lock
flock -n 9 || { echo "!! already running: two runs on one machine slow each other down"; exit 1; }
app=${1:-}; OUT=$PWD/ports/$app/results/read-ahead
case $app in
  keycloak) ARMS=(baseline fetch fetch-ahead profile profile-ahead); NET=(TIERLESS_RTT_MS=80 TIERLESS_BPS=20000000 TIERLESS_H2=1 TIERLESS_GZIP=1); rows=measure-rtt80-bps20000000-h2-gzip.jsonl ;;
  inventree) ARMS=(baseline fetch fetch-ahead); NET=(TIERLESS_RTT_MS=80); rows=measure-rtt80.jsonl ;;
  *) echo "usage: bash ports/drive-read-ahead.sh keycloak|inventree"; exit 2 ;;
esac
# Ctrl-C ends the running suite, too: timeout keeps it out of the terminal's reach
trap 'kill $!; exit 130' INT
# 4: not a clean run of this arm (suite.mts); 124: it hung; no counts at the end: it never ran
broken() { [ "$1" = 4 ] || [ "$1" = 124 ] || ! grep -qE "[0-9]+ (passed|failed)" "$2" && echo "!! exit $1 ($2)"; }
if [ ! -s "$OUT/rules.json" ]; then
  requests=$PWD/ports/work/$app/requests.jsonl
  echo "== recording the other spec files ($(date -u +%H:%M))"
  rm -f "$requests"                                               # never learn from the run before
  env TIERLESS_RECORD="$requests" TIERLESS_SPEC="^(?!.*($(xargs < "$OUT/held-out.txt" | tr ' ' '|')))" timeout 5400 node "ports/$app/suite.mts" > "$OUT/record.log" 2>&1 & wait $!
  broken $? "$OUT/record.log" && exit 1
  node packages/tierless/bin/tierless.mjs learn "$requests" "$OUT/rules.json" || exit 1
fi
for r in $(seq 1 "${ROUNDS:-2}"); do
  for i in "${!ARMS[@]}"; do
    arm=${ARMS[$(( (r - 1 + i) % ${#ARMS[@]} ))]}; part=$OUT/$arm-r$r; work=ports/work/$app; flag=(); vars=("${NET[@]}")
    [ -s "$part.jsonl" ] && continue
    case $arm in
      baseline) work+=-baseline; flag=(--baseline) ;;
      profile*) vars+=(TIERLESS_PROFILE="$PWD/ports/work/keycloak/profile-full.json") ;;
    esac
    [[ $arm = *-ahead ]] && vars+=(TIERLESS_READ_AHEAD="$OUT/rules.json")
    rm -f "$work/$rows" "$work/io.txt" "$part.gateway.log"       # never copy the run before
    echo "== round $r: $arm ($(date -u +%H:%M))"
    env "${vars[@]}" TIERLESS_WIRE_LOG="$part.gateway.log" TIERLESS_SPEC="$(cat "$OUT/held-out.txt")" timeout 5400 node "ports/$app/suite.mts" "${flag[@]}" > "$part.log" 2>&1 & wait $!
    broken $? "$part.log" && exit 1
    cp "$work/server.log" "$part.server.log"
    cp "$work/io.txt" "$part.io" && cp "$work/$rows" "$part.jsonl" || { echo "!! $arm wrote no rows ($part.log)"; exit 1; }
    grep -oE "[0-9]+ (passed|failed|flaky|did not run|skipped)" "$part.log" | tail -5 | tr '\n' ' '; echo
    n() { grep -cE "$1" "$part.gateway.log"; }
    [[ $arm = *-ahead ]] && echo "$arm r$r: $(n '"used":true') early answers used, $(n '"used":false') not, $(n '"d":"in".*"t":"exec"') requests the pages sent themselves" | tee -a "$OUT/early.txt"
  done
done
node ports/report-io.mts "$OUT" --cross-end=1.4
