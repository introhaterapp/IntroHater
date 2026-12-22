#!/usr/bin/env bash
# Launch the sharded multi-key MediaLookup catalog sync (v3) on the Micro.
#
# Topology: SHARD_COUNT containers, one per API key.
#   shard 0      -> production key (from ~/introhater/.env.production, no override)
#   shard N >= 1 -> key from ~/introhater/.env.tidb<N+1>  (file contains ONE line:
#                   MEDIA_LOOKUP_API_KEY=<key>, chmod 600, never printed by this script)
#
# IMPORTANT: shard 0 burns the SAME production key as the v2 runner, so v3
# REPLACES v2. This script refuses to start while the v2 supervisor or the
# theintrodb-v2 container is alive, unless run with --replace-v2, which stops
# both first. v3 reads v2's done list at start, so no walked show is repeated.
#
# RAM guard: the Micro has 1 GB. Each shard is capped at 256 MB and the
# script refuses to launch if free memory is under 300 MB. Two shards is
# the sane ceiling on this box; a third key belongs on the PC (see RUNBOOK).
#
# Usage:
#   ./launch-v3.sh --dry-run            # print the plan, change nothing
#   ./launch-v3.sh --replace-v2 2       # launch 2 shards, stopping v2 first
set -euo pipefail

DRY=0; REPLACE=0; COUNT=""
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --replace-v2) REPLACE=1 ;;
    [0-9]*) COUNT="$a" ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done
COUNT="${COUNT:-2}"
cd ~/introhater

echo "plan: $COUNT shard(s), image introhater:latest, runner run-theintrodb-v3.js"

# --- v2 overlap guard ---
V2_ALIVE=0
pgrep -f hydration-supervisor >/dev/null 2>&1 && V2_ALIVE=1
docker ps --format '{{.Names}}' | grep -qx theintrodb-v2 && V2_ALIVE=1
if [ "$V2_ALIVE" = 1 ]; then
  if [ "$REPLACE" = 1 ]; then
    echo "stopping v2 supervisor + container (v3 shard 0 replaces v2 on the production key)"
    [ "$DRY" = 0 ] && pkill -f hydration-supervisor || true
    [ "$DRY" = 0 ] && docker rm -f theintrodb-v2 >/dev/null 2>&1 || true
  else
    echo "REFUSING: v2 supervisor/container still alive and shard 0 would double-burn the production key." >&2
    echo "Re-run with --replace-v2 if v3 is meant to take over." >&2
    exit 1
  fi
fi

# --- RAM guard ---
FREE_MB=$(free -m | awk '/^Mem:/ {print $7}')
echo "available memory: ${FREE_MB} MB"
if [ "$FREE_MB" -lt 300 ]; then
  echo "REFUSING: under 300 MB available on a 1 GB box; shards would swap-thrash the live app." >&2
  exit 1
fi

# --- key files for shards >= 1 ---
for i in $(seq 1 $((COUNT - 1))); do
  KF="$HOME/introhater/.env.tidb$((i + 1))"
  if [ ! -f "$KF" ]; then echo "MISSING key file for shard $i: $KF (one line: MEDIA_LOOKUP_API_KEY=..., chmod 600)" >&2; exit 1; fi
  if [ "$(stat -c %a "$KF")" != "600" ]; then echo "REFUSING: $KF must be chmod 600" >&2; exit 1; fi
  grep -qx 'MEDIA_LOOKUP_API_KEY=.\+' "$KF" || { echo "REFUSING: $KF has no MEDIA_LOOKUP_API_KEY line" >&2; exit 1; }
done

# --- launch ---
for i in $(seq 0 $((COUNT - 1))); do
  NAME="theintrodb-v3-$i"
  # Shard >= 1 gets ONLY its own key file as a docker env-file. The runner
  # reads .env.production itself for every other value, and its loader never
  # overwrites a variable already in the environment — so the shard key is
  # guaranteed to win, with no dependence on docker's env-file precedence.
  ENV_ARGS=(--env-file "$HOME/introhater/.env.production")
  if [ "$i" -ge 1 ]; then ENV_ARGS=(--env-file "$HOME/introhater/.env.tidb$((i + 1))"); fi
  echo "shard $i -> container $NAME (memory 256m, SHARD_INDEX=$i, SHARD_COUNT=$COUNT)"
  if [ "$DRY" = 0 ]; then
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    docker run -d --name "$NAME" --restart no --memory=256m --user root \
      "${ENV_ARGS[@]}" \
      -e SHARD_INDEX="$i" -e SHARD_COUNT="$COUNT" \
      -v "$HOME/introhater/run-theintrodb-v3.js:/app/run-theintrodb-v3.js:ro" \
      -v "$HOME/introhater/.env.production:/app/.env.production:ro" \
      introhater:latest node run-theintrodb-v3.js
  fi
done
echo "done. Logs: docker logs -f theintrodb-v3-<shard>"
