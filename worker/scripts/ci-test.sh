#!/usr/bin/env bash
# Batched vitest runner for CI (and local full-suite runs).
#
# The @cloudflare/vitest-pool-workers pool cannot collect the whole worker suite
# in a single process — it hits cloudflare:test collection failures and exhausts
# the pool. So we run each test/ subdirectory and the top-level test/*.test.ts
# files as their own `vitest run`, clearing the Vite cache before each batch, and
# aggregate the results. Auto-discovers directories so new test folders are
# picked up without editing this script.
#
# Lanes. A workers-pool batch runs on about one core (`singleWorker`), so the
# batches run concurrently, one lane per core. Two vitest processes in one tree
# corrupt .vite and .wrangler/tmp, so every lane is its own copy of worker/
# under .ci-lanes/ (source copied, node_modules hardlinked or cloned, the repo's
# other top-level entries symlinked beside it for the tests that read ../bench
# or ../schema). Each lane takes the next unclaimed batch until none are left;
# a batch's output is printed whole when it finishes.
#
#   CI_TEST_LANES       lanes (default: 1 below 4 usable cores, else the core
#                       count capped at 4; 1 = serial, in place, with live
#                       output, as before lanes existed)
#   CI_TEST_SPLIT_DIRS  space-separated dirs split into one chunk of test files
#                       per lane and run first (default: test/tz-matrix/, the
#                       longest batch by far); "" = no split
#   CI_TEST_KEEP_LANES  1 = leave .ci-lanes/ in place afterwards (debugging)
#
# Run from the worker/ directory: `bash scripts/ci-test.sh` (or `npm run test:ci`).
# Pinned by bin/test_ci_test_lanes.py.
set -uo pipefail

here="$(pwd)"
root="$here/.ci-lanes"

# nproc counts the CPUs this process may use (affinity, cgroups); macOS has
# no nproc, so sysctl there, by absolute path too: it lives in /usr/sbin,
# which a minimal PATH (the release's promote.py) leaves out.
cores="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || /usr/sbin/sysctl -n hw.ncpu 2>/dev/null || echo 1)"
lanes="${CI_TEST_LANES:-auto}"
if [ "$lanes" = auto ]; then
  # Serial below 4 usable cores: on GitHub's 2-vCPU runner two lanes saved
  # only ~18% (19.4 → 15.9 min) and starved vitest-pool-workers' keepalive,
  # failing a random test with "Network connection lost" (CI run #528).
  lanes="$cores"
  [ "$lanes" -lt 4 ] && lanes=1
  [ "$lanes" -gt 4 ] && lanes=4
fi
case "$lanes" in '' | *[!0-9]* | 0) echo "CI_TEST_LANES must be a positive integer or auto, got '$lanes'" >&2; exit 2 ;; esac
split_dirs="${CI_TEST_SPLIT_DIRS-test/tz-matrix/}"

# The batch list, one per line: "<label>\t<vitest targets>". Split chunks first,
# then the directories largest first (bytes of test files, a rough cost proxy),
# then the top-level files.
batches="$(mktemp)"
trap 'rm -f "$batches"' EXIT

is_split() {
  [ "$lanes" -gt 1 ] || return 1
  local s
  for s in $split_dirs; do [ "$s" = "$1" ] && return 0; done
  return 1
}

shopt -s nullglob
for d in $split_dirs; do
  is_split "$d" || continue
  [ -d "$d" ] || continue
  files=("$d"*.test.ts)
  [ ${#files[@]} -gt 0 ] || continue
  n="$lanes"
  [ "$n" -gt ${#files[@]} ] && n=${#files[@]}
  for ((k = 0; k < n; k++)); do
    chunk=""
    for ((j = k; j < ${#files[@]}; j += n)); do chunk="$chunk ${files[j]}"; done
    printf '%s\t%s\n' "$d (part $((k + 1))/$n)" "${chunk# }" >> "$batches"
  done
done
for d in test/*/; do
  is_split "$d" && continue
  size=0
  for f in $(find "$d" -name '*.test.ts'); do size=$((size + $(wc -c < "$f"))); done
  printf '%s\t%s\t%s\n' "$size" "$d" "$d"
done | sort -rn | cut -f2- >> "$batches"
toplevel=(test/*.test.ts)
if [ ${#toplevel[@]} -gt 0 ]; then
  printf '%s\t%s\n' "test/ (top-level files)" "${toplevel[*]}" >> "$batches"
fi
shopt -u nullglob

total="$(wc -l < "$batches" | tr -d ' ')"
[ "$lanes" -gt "$total" ] && lanes="$total"
echo "lanes: $lanes (cores: $cores, batches: $total)"

failed_batches=()

# ---------------------------------------------------------------------------
# Serial: in place, live output.
# ---------------------------------------------------------------------------
if [ "$lanes" -le 1 ]; then
  while IFS=$'\t' read -r label targets; do
    echo "::group::vitest ${label}"
    rm -rf node_modules/.vite 2>/dev/null || true
    # shellcheck disable=SC2086 # targets is a space-separated list of paths
    if npx vitest run $targets < /dev/null; then
      echo "::endgroup::"
    else
      echo "::endgroup::"
      echo "::error::batch failed: ${label}"
      failed_batches+=("${label}")
    fi
  done < "$batches"
  echo
  if [ ${#failed_batches[@]} -gt 0 ]; then
    echo "FAILED batches (${#failed_batches[@]}):"
    printf '  - %s\n' "${failed_batches[@]}"
    exit 1
  fi
  echo "All test batches passed."
  exit 0
fi

# ---------------------------------------------------------------------------
# Lanes.
# ---------------------------------------------------------------------------
lane_pids=()
cleanup() {
  for p in "${lane_pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done
  rm -f "$batches"
  [ "${CI_TEST_KEEP_LANES:-}" = 1 ] || rm -rf "$root"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

rm -rf "$root"
mkdir -p "$root/claims" "$root/failed" "$root/logs"
repo="$(cd .. && pwd)"

copy_modules() { # hardlinks (GNU cp), else a clone (APFS), else a plain copy
  cp -al "$1" "$2" 2>/dev/null || { rm -rf "$2"; cp -Rc "$1" "$2" 2>/dev/null; } \
    || { rm -rf "$2"; cp -R "$1" "$2"; }
}

for ((i = 0; i < lanes; i++)); do
  lane="$root/lane$i"
  mkdir -p "$lane/worker"
  for sib in "$repo"/* "$repo"/.[!.]*; do
    [ -e "$sib" ] || continue
    name="$(basename "$sib")"
    case "$name" in worker | .git) continue ;; esac
    ln -s "$sib" "$lane/$name"
  done
  tar -C "$here" --exclude=./node_modules --exclude=./.ci-lanes --exclude=./.wrangler \
    --exclude=./.local-e2e -cf - . | tar -C "$lane/worker" -xf - \
    || { echo "::error::lane $i: copying worker/ failed"; exit 1; }
  if [ -d node_modules ]; then
    copy_modules "$here/node_modules" "$lane/worker/node_modules" \
      || { echo "::error::lane $i: copying node_modules failed"; exit 1; }
  fi
done

# Creates a file only if it doesn't exist, atomically: bash's own noclobber
# redirection opens it O_CREAT|O_EXCL. The batch claims and the print lock use
# it, not `mkdir`, whose exclusion depends on the coreutils build (CI's Ubuntu
# 26.04 runner interleaved two batches' groups under a mkdir lock).
take() { (set -o noclobber; : > "$1") 2>/dev/null; }

# Prints a finished batch's output as one group, one batch at a time.
print_batch() { # label log status seconds lane
  until take "$root/print.lock"; do sleep 0.05; done
  echo "::group::vitest $1 (lane $5, $4s)"
  cat "$2"
  echo "::endgroup::"
  [ "$3" = ok ] || echo "::error::batch failed: $1"
  rm -f "$root/print.lock"
}

run_lane() { # lane index
  local i="$1" n=0 label targets log start status
  cd "$root/lane$i/worker" || exit 1
  while IFS=$'\t' read -r label targets; do
    n=$((n + 1))
    take "$root/claims/$n" || continue
    log="$root/logs/$n.log"
    rm -rf node_modules/.vite 2>/dev/null || true
    start="$(date +%s)"
    # shellcheck disable=SC2086 # targets is a space-separated list of paths
    if npx vitest run $targets > "$log" 2>&1 < /dev/null; then status=ok; else
      status=failed
      printf '%s\n' "$label" > "$root/failed/$n"
    fi
    print_batch "$label" "$log" "$status" "$(($(date +%s) - start))" "$i"
  done < "$batches"
}

for ((i = 0; i < lanes; i++)); do
  run_lane "$i" &
  lane_pids+=("$!")
done
lane_crashed=0
for p in "${lane_pids[@]}"; do wait "$p" || lane_crashed=1; done
lane_pids=()

shopt -s nullglob
for f in "$root/failed/"*; do failed_batches+=("$(cat "$f")"); done
claimed=("$root/claims/"*)
shopt -u nullglob

echo
if [ "$lane_crashed" = 1 ] || [ ${#claimed[@]} -ne "$total" ]; then
  echo "::error::a lane stopped early (${#claimed[@]} of $total batches claimed)"
  failed_batches+=("(lane crash)")
fi
if [ ${#failed_batches[@]} -gt 0 ]; then
  echo "FAILED batches (${#failed_batches[@]}):"
  printf '  - %s\n' "${failed_batches[@]}"
  exit 1
fi
echo "All test batches passed."
