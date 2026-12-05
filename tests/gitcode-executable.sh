#!/usr/bin/env bash
# Run from the plugin root after scripts/build.sh, passing the release tgz.
set -euo pipefail

source_dir="$(pwd -P)"
archive="$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")"
test_dir="$(mktemp -d)"
trap 'rm -rf "$test_dir"' EXIT
cd "$test_dir"
printf '{"private":true,"packageManager":"pnpm@11.7.0"}\n' > package.json

# Exercise the same package-manager transition as a profile self-update.
pnpm add --config.auto-install-peers=false "link:$source_dir"
cli="node_modules/dsh-superagent/scripts/gitcode-gh"
test -x "$cli"
pnpm add --config.auto-install-peers=false "file:$archive"
installed_dir="$(cd node_modules/dsh-superagent && pwd -P)"
if [[ "$installed_dir" == "$source_dir" || ! -x "$cli" ]]; then
  echo "The tgz installation must provide its own executable scripts/gitcode-gh" >&2
  exit 1
fi

# With no arguments the CLI exits 1 with usage, without reading credentials.
for entry in "$cli" node_modules/.bin/gitcode-gh; do
  exit_code=0
  output="$("$entry" 2>&1)" || exit_code=$?
  [[ "$exit_code" == 1 && "$output" == 'gh: Use api, auth, or pr' ]]
done
