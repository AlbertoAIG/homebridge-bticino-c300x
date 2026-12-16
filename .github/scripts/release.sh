#!/usr/bin/env bash
# Publishes a GitHub release, with the npm package attached, for every version
# of the plugin that has none yet: the versions listed in
# .github/release-history and the version in package.json at the pushed
# commit. A release that exists but lacks its package gets the package.
# Needs git, node, npm and gh (with GH_TOKEN).
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
NAME=$(node -p "require('./package.json').name")
HEAD_VERSION=$(node -p "require('./package.json').version")
HEAD_COMMIT=$(git rev-parse HEAD)
WORK=$(mktemp -d)
cleanup() {
  # (No grep here: with nothing published it finds nothing, which must not
  # fail the run.)
  git worktree list --porcelain | sed -n 's/^worktree //p' | while read -r dir; do
    case "$dir" in "$WORK"/*) git worktree remove --force "$dir" || true ;; esac
  done
  rm -rf "${WORK:?}"
}
trap cleanup EXIT

# The package of a version, built from its commit. The version is set from
# the release, so a commit whose package.json carries a wrong number still
# gives a package with the right one.
build_package() {
  local version=$1 commit=$2 dir="$WORK/$1"
  git worktree add --quiet --detach "$dir" "$commit"
  (
    cd "$dir"
    npm version "$version" --no-git-tag-version --allow-same-version >/dev/null
    npm pack --silent >/dev/null
  )
  echo "$dir/$NAME-$version.tgz"
}

publish() {
  local version=$1 commit=$2 latest=$3 tag="v$1"
  local file="$NAME-$version.tgz"
  if gh release view "$tag" >/dev/null 2>&1; then
    if gh release view "$tag" --json assets --jq '.assets[].name' | grep -qxF "$file"; then
      echo "$tag: already published."
    else
      echo "$tag: adding $file to the existing release."
      gh release upload "$tag" "$(build_package "$version" "$commit")"
    fi
    return
  fi
  local package title notes
  package=$(build_package "$version" "$commit")
  title=$(git log -1 --format=%s "$commit")
  # The commit message without its subject and trailers.
  notes=$(git log -1 --format=%b "$commit" | grep -vE '^(Co-Authored-By|Claude-Session):' || true)
  echo "$tag: publishing from ${commit:0:7} (latest: $latest)."
  gh release create "$tag" "$package" --target "$commit" --title "$title" --notes "${notes:-$title}" --latest="$latest"
}

listed_head=false
while read -r version commit _; do
  case "$version" in ''|'#'*) continue ;; esac
  latest=false
  if [ "$version" = "$HEAD_VERSION" ]; then
    latest=true
    listed_head=true
  fi
  publish "$version" "$commit" "$latest"
done < .github/release-history

if [ "$listed_head" = false ]; then
  publish "$HEAD_VERSION" "$HEAD_COMMIT" true
fi
