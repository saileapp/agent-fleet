#!/bin/sh
# Run in CI or on a development machine, against a trusted upstream ref.
# Neither the index nor the working tree of this checkout is used for builds.
set -eu
cd "$(git rev-parse --show-toplevel)"
upstream=$(git rev-parse --verify "${1:-upstream/main}^{commit}")
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
echo "Checking $(git rev-parse HEAD) with $upstream"
golden=control-plane/testdata/routes.golden
if ! git merge-tree --write-tree --name-only HEAD "$upstream" > "$tmp/result"; then
  # Accept only a conflict in the generated file. A second conflict,
  # a missing merge base or a failed Git command stops the check.
  conflicts=$(sed '1d; /^$/q' "$tmp/result")
  if [ "$conflicts" != "$golden" ]; then
    cat "$tmp/result" >&2
    exit 1
  fi
fi
tree=$(head -1 "$tmp/result")
git archive -o "$tmp/tree.tar" "$tree"
mkdir "$tmp/src"
tar xf "$tmp/tree.tar" -C "$tmp/src"
cd "$tmp/src"
if grep -q '^<<<<<<< ' "$golden"; then
  # The counter is the only line that may differ. Never accept changes
  # to the route set just because regenerating the fixture makes it green.
  sed -n '/^<<<<<<< /,/^>>>>>>> /p' "$golden" | sed -E 's/^(<<<<<<<|>>>>>>>) .*/marker/;s/^# count: [0-9]+$/count/' > "$tmp/markers"
  printf 'marker\ncount\n=======\ncount\nmarker\n' | diff -u - "$tmp/markers"
  sed '/^<<<<<<< /,/^>>>>>>> /d' "$golden" > "$tmp/expected"
  (cd control-plane && go test -p 2 -run '^TestRouteTableGolden$' . -update-routes-golden)
  sed '/^# count: /d' "$golden" | diff -u "$tmp/expected" -
  echo "Route count regenerated. Refresh the same fixture when merging."
fi
grep -Fx 'POST /api/sandbox-sessions' "$golden"
(cd control-plane && go test -p 2 -count=1 -run 'TestSandboxMCP|TestSandboxRelayMembership|TestRouteTable|TestWireMapGolden|TestMainFilesAllowlist' . ./internal/mcpsrv)
(cd sandbox && npm ci --ignore-scripts --no-audit --no-fund && npm run check && npm test)
cd console
npm ci --no-audit --no-fund
npm run typecheck
npm run i18n:lint
npx vitest run --maxWorkers=1 src/features/sandboxes src/layout/migrate.test.ts src/layout/ops.test.ts
VITE_SESSION_MODE=sandbox npm run build
