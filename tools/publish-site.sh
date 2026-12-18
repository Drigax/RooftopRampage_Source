#!/usr/bin/env bash
# Publishes the production build to the GitHub Pages site repo.
#
# Builds RooftopRampage_Source (npm run build, which fails if a debug hook reached the bundle), copies dist/ into the
# site repo with rsync --delete, and commits it there as "YYYY.MM.DD.N - CHANGE": today's date, N counting today's
# releases from 0. With --push it also pushes the site repo, which GitHub Pages serves within a few minutes.
#
# Refuses to run unless the source repo is on a clean master that matches origin/master, so every release comes from
# a pushed source commit, and unless the site repo is clean.
#
# Usage: tools/publish-site.sh "<player-facing change, lower case>" [--push] [SITE_DIR=../RooftopRampage]
#   tools/publish-site.sh "gunman fires bullets, reloads, and has new air kicks" --push
set -euo pipefail

change="${1:-}"
if [[ -z "$change" ]]; then
    echo "usage: tools/publish-site.sh \"<player-facing change>\" [--push] [SITE_DIR]" >&2
    exit 1
fi
shift
push=0
if [[ "${1:-}" == "--push" ]]; then
    push=1
    shift
fi

source_dir="$(cd "$(dirname "$0")/.." && pwd)"
site_dir="$(cd "${1:-$source_dir/../RooftopRampage}" && pwd)"

fail() { echo "FAIL: $*" >&2; exit 1; }

cd "$source_dir"
[[ "$(git rev-parse --abbrev-ref HEAD)" == "master" ]] || fail "source repo is not on master"
[[ -z "$(git status --porcelain)" ]] || fail "source repo has uncommitted changes"
git fetch -q origin master
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/master)" ]] || fail "source master does not match origin/master; push it first"
source_commit="$(git rev-parse --short HEAD)"
echo "source: master at $source_commit, clean and pushed"

[[ -z "$(git -C "$site_dir" status --porcelain)" ]] || fail "site repo $site_dir has uncommitted changes"
[[ "$(git -C "$site_dir" rev-parse --abbrev-ref HEAD)" == "master" ]] || fail "site repo is not on master"

echo "building production bundle"
npm run build < /dev/null

echo "copying dist/ to $site_dir"
rsync -a --delete --exclude .git "$source_dir/dist/" "$site_dir/"

cd "$site_dir"
for forbidden in CLAUDE.md AGENTS.md; do
    [[ ! -e "$forbidden" ]] || fail "site repo would hold $forbidden"
done
if find . -path ./.git -prune -o -name '*.map' -print | grep -q .; then
    fail "site repo would hold source maps"
fi
if [[ -z "$(git status --porcelain)" ]]; then
    echo "site already matches this build; nothing to publish"
    exit 0
fi
git status --short

today="$(date +%Y.%m.%d)"
count="$(git log --format=%s | grep -c "^$today\." || true)"
subject="$today.$count - $change"
git add -A
git commit -q -m "$subject"
echo "committed site: $(git log -1 --format='%h %s')"

if [[ "$push" == 1 ]]; then
    git push -q origin master
    echo "pushed site; GitHub Pages updates within a few minutes"
else
    echo "not pushed; run: git -C $site_dir push origin master"
fi
