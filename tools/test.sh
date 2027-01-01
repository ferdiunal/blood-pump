#!/usr/bin/env bash
# Checks and tests everything against a Redis server of its own, in a Docker
# container that is removed again.
#
#   tools/test.sh [what to test...]
#   REDIS_IMAGE=redis:7.2-alpine tools/test.sh
set -euo pipefail
cd "$(dirname "$0")/.."

image=${REDIS_IMAGE:-redis:8.4.10-alpine}
name=blood-pump-test-$$-$RANDOM
trap 'docker rm --force "$name" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# Docker picks a free port.
docker run --detach --rm --name "$name" --publish 127.0.0.1:0:6379 "$image" >/dev/null
address=$(docker port "$name" 6379/tcp)
for _ in {1..100}; do
    [[ $(docker exec "$name" redis-cli ping 2>/dev/null) == PONG ]] && break
    sleep 0.1
done
[[ $(docker exec "$name" redis-cli ping) == PONG ]]

export REDIS_URL="redis://$address"
# These would point the tests somewhere else.
unset REDIS_CLUSTER REDIS_CA
# A test that passed against another server has to run again.
export BLOOD_NO_VERDICT_CACHE=1
# Some tests count milliseconds and another keeps the server busy on purpose:
# run them one at a time.
export BLOOD_JOBS=${BLOOD_JOBS:-1}

blood check
blood test "$@"
