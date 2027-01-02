set -euo pipefail

# Cargo resolves every workspace member even when building a single package.
sourceDir=$1
cp -R "$sourceDir/verusdoc" .
yq -p toml -o toml '.workspace.members = ["verusdoc"] | del(.profile.dev.package, .profile.release.package)' \
  "$sourceDir/Cargo.toml" > Cargo.toml

if [[ $# == 2 ]]; then
  cp "$2" Cargo.lock
else
  cp "$sourceDir/Cargo.lock" .
  chmod u+w Cargo.lock
  cargo update --workspace
fi

yq eval-all -e -p toml -o json '
  .package |= map([.name, .version, .source, .checksum] | @json) |
  (select(fileIndex == 0).package - select(fileIndex == 1).package) | length == 0
' Cargo.lock "$sourceDir/Cargo.lock" > /dev/null || {
  echo "verusdoc dependencies diverged from the upstream Cargo.lock" >&2
  exit 1
}
