#!/usr/bin/env bash
# Start (or restart) the fake Hetzner the backend probes run against
# (test/fake-provider-server.ts, run by bun in a container) and print the
# example app's env lines for it on stdout:
#
#   HETZNER_TOKEN=fake-hetzner-token
#   HETZNER_TEST_ENDPOINT=http://fl-fake:4010/v1
#
# Set them on the deployment with:
#
#   scripts/fake-provider-up.sh | while IFS='=' read -r name value; do
#     bunx convex env set "$name" "$value" < /dev/null
#   done
#
# (`< /dev/null`: a CLI reading stdin would eat the next line,
# HETZNER_TEST_ENDPOINT, and the dummy token would go to real Hetzner.)
#
# It joins the docker network FL_NETWORK (default fl-net, created if
# missing), where scripts/convex-up.sh's backend is fl-convex: the fake is
# fl-fake there, a single-label name `testEndpoints` accepts, and it
# reaches the app's booted route at http://fl-convex:3211. The probes reach
# the fake at http://127.0.0.1:${FL_FAKE_PORT:-3330}.
#
# The token is a dummy: the fake holds nothing real and calls no provider.
# A restart forgets every fake server. Remove it with `docker rm -f fl-fake`.
set -euo pipefail

cd "$(dirname "$0")/.."

# Pinned by digest (resolved 2026-12-10 with `docker buildx imagetools
# inspect oven/bun:1.4.5-alpine`): the bun CI runs.
BUN_IMAGE="oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b"
NETWORK="${FL_NETWORK:-fl-net}"
PORT="${FL_FAKE_PORT:-3330}"
TOKEN="fake-hetzner-token"

docker network inspect "$NETWORK" >/dev/null 2>&1 ||
  docker network create "$NETWORK" >/dev/null

docker rm -f fl-fake >/dev/null 2>&1 || true
docker run -d --name fl-fake --network "$NETWORK" \
  -p "127.0.0.1:${PORT}:4010" \
  -v "$PWD/test/fake-provider-server.ts:/fake/server.ts:ro" \
  -e FAKE_HETZNER_TOKEN="$TOKEN" -e PORT=4010 \
  "$BUN_IMAGE" bun /fake/server.ts >/dev/null
echo "started fl-fake on 127.0.0.1:${PORT}" >&2

for _ in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:${PORT}/_fake/requests" >/dev/null; then
    echo "HETZNER_TOKEN=${TOKEN}"
    echo "HETZNER_TEST_ENDPOINT=http://fl-fake:4010/v1"
    exit 0
  fi
  sleep 0.5
done
echo "fl-fake is not answering on 127.0.0.1:${PORT}" >&2
docker logs --tail 50 fl-fake >&2
exit 1
