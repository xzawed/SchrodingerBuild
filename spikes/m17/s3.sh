#!/bin/bash
# M17 S3 (throwaway): the engine and the CLI's unpacking on a Linux host's own disk, as they are and with side-by-side reads.
# s3.sh <dir of the bundles> <dir of the trees>
set -euo pipefail
B=$1; D=$2
run() { # <label> <bundle> <tree> [args]
  local label=$1 bundle=$2 tree=$3; shift 3
  docker run --rm --network none --tmpfs /workspace:exec,size=3g -v "$B/$bundle.mjs:/s.mjs:ro" -v "$D/$tree/t0:/repo:ro" --entrypoint node node:22-bookworm /s.mjs /repo "$@" | sed "s/^/$label $tree $* /"
}
for cache in cold warm; do
  for n in 1 2 3; do
    for tree in g3k g20k; do
      for v in base new; do
        [ $cache = cold ] && { sync; echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null; }
        run "$cache engine-$v" "scan-$v" $tree
      done
      for k in 1 32; do
        [ $cache = cold ] && { sync; echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null; }
        run "$cache cli" cli $tree $k
      done
    done
  done
done
