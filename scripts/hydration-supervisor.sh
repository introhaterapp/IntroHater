#!/bin/bash
while true; do
  docker rm -f theintrodb-v2 >/dev/null 2>&1
  docker run --name theintrodb-v2 --memory=420m --user root --env-file ~/introhater/.env.production -v ~/introhater/.env.production:/app/.env.production -v ~/introhater/run-media-lookup-v2.js:/app/run-media-lookup-v2.js introhater:latest node run-media-lookup-v2.js >> /tmp/catalog-sync-v2.log 2>&1
  if tail -5 /tmp/catalog-sync-v2.log | grep -q "USAGE FLOOR REACHED"; then
    NOW=$(date -u +%s); MID=$(( (NOW/86400 + 1)*86400 + 300 )); WAIT=$(( MID - NOW ))
    echo "supervisor: floored, sleeping ${WAIT}s until next UTC day" >> /tmp/catalog-sync-v2.log
    sleep $WAIT
  else
    echo "supervisor: runner exited without floor halt, stopping" >> /tmp/catalog-sync-v2.log
    break
  fi
done
