#!/usr/bin/env bash
# Switchyard demo: two agents change the same line, and fleet says so before you merge.
# Works in a new temporary folder. It does not touch your own repositories.
# Needs Git 2.38+, Node 18.17+ and: npm install -g @switchyardhq/switchyard
#
#   bash scripts/demo.sh [path to fleet]
#
# Exits 1 if any step does not end the way its comment says.
set -eu
fleet="${1:-fleet}"
dir="$(mktemp -d)"
cd "$dir"

step() { # step <expected exit code> <fleet arguments...>
  want="$1"; shift
  printf '\n$ fleet %s\n' "$*"
  got=0
  "$fleet" "$@" || got=$?
  if [ "$got" != "$want" ]; then
    printf 'demo: expected exit %s, got %s\n' "$want" "$got" >&2
    exit 1
  fi
}
routes() { printf 'export const routes = [\n  %s,\n];\n' "$1" > src/routes.ts; }

git init -q
git checkout -q -b main
git config user.name Demo
git config user.email demo@example.com
git config core.autocrlf false
mkdir src
routes '"/home"'
git add . && git commit -qm "chore: start demo"
step 0 init
git add . && git commit -qm "chore: add fleet files"
step 0 spawn claude
step 0 spawn codex

# Stand-ins for two agents working at the same time.
(cd .fleet/worktrees/claude && routes '"/home", "/billing"' && git commit -qam "feat: add billing route")
(cd .fleet/worktrees/codex && routes '"/home", "/admin"' && git commit -qam "feat: add admin route")

step 1 check                  # src/routes.ts will conflict
step 1 merge claude           # refused while codex is active
step 0 remove codex --force
step 0 merge claude
step 0 undo                   # rolled back, and claude's folder is there again
grep -q billing src/routes.ts && { echo 'demo: undo left the merge in place' >&2; exit 1; }
printf '\nDone. Demo folder: %s\n' "$dir"
