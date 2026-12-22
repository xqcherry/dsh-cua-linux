#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p "require('./package.json').version")
tag=${1:-v$version}
if [[ "$tag" != "v$version" ]]; then
  echo "Expected tag v$version, got $tag" >&2
  exit 1
fi

out=$(mktemp -d)
node scripts/release-notes.mjs "$tag" > "$out/notes.md"
file=$(npm pack --silent --ignore-scripts --pack-destination "$out")
mv "$out/$file" "$out/dsh-cua-linux.tgz"
tar -xzf "$out/dsh-cua-linux.tgz" -C "$out"
for path in index.js cordis.patch.yml lib/*.py lib/*.js lib/flow/*.js; do
  cmp "$path" "$out/package/$path"
done
# Resolve dependencies from the locked install, not a fresh registry lookup.
ln -s "$PWD/node_modules" "$out/node_modules"
cd "$out"
node --input-type=module - "$version" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as plugin from './package/index.js'
const pkg = JSON.parse(readFileSync('./package/package.json'))
assert.equal(pkg.version, process.argv[2])
assert.equal(pkg.name, 'dsh-cua-linux')
assert.equal(plugin.name, pkg.name)
assert.equal(typeof plugin.apply, 'function')
JS
sha256sum dsh-cua-linux.tgz > dsh-cua-linux.tgz.sha256
sha256sum -c dsh-cua-linux.tgz.sha256 >&2
echo "$out"
