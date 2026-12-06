set -euo pipefail

evidenceFile="$TMPDIR/paseo-home-module-evidence.txt"
: >"$evidenceFile"
cleanup() { rm -rf -- "$PASEO_HOME"; }
trap cleanup EXIT

rm -rf -- "$PASEO_HOME"
"$EMPTY_RUNNER"
test -d "$PASEO_HOME"
test "$(stat -c %a "$PASEO_HOME")" = 700
test ! -e "$PASEO_HOME/config.json"
printf 'scenario=fresh-empty-settings path=%s configAbsent=true directoryMode=%s\n' "$PASEO_HOME/config.json" "$(stat -c %a "$PASEO_HOME")" >>"$evidenceFile"

printf '%s\n' 'runtime-owned config' >"$PASEO_HOME/config.json"
beforeEmptyInode="$(stat -c %i "$PASEO_HOME/config.json")"
"$EMPTY_RUNNER"
test "$(cat "$PASEO_HOME/config.json")" = 'runtime-owned config'
afterEmptyInode="$(stat -c %i "$PASEO_HOME/config.json")"
test "$afterEmptyInode" = "$beforeEmptyInode"
printf 'scenario=empty-settings-retain path=%s content=%s inode=%s\n' "$PASEO_HOME/config.json" "$(cat "$PASEO_HOME/config.json")" "$afterEmptyInode" >>"$evidenceFile"

printf '%s\n' 'runtime-owned config' >"$PASEO_HOME/config.json"
beforeManagedInode="$(stat -c %i "$PASEO_HOME/config.json")"
"$MAIN_RUNNER"
test ! -L "$PASEO_HOME/config.json"
test -f "$PASEO_HOME/config.json"
test "$(stat -c %a "$PASEO_HOME")" = 700
test "$(stat -c %a "$PASEO_HOME/config.json")" = 600
test -w "$PASEO_HOME/config.json"
afterManagedInode="$(stat -c %i "$PASEO_HOME/config.json")"
test "$beforeManagedInode" != "$afterManagedInode"
jq -e '.daemon.mcp == { "enabled": true, "injectIntoAgents": false }' "$PASEO_HOME/config.json" >/dev/null
test "$(cat "$PASEO_HOME/fixture-argv-count")" = 1
test "$(cat "$PASEO_HOME/fixture-argv")" = '--no-relay'
test "$(cat "$PASEO_HOME/fixture-node-env")" = production
test "$(cat "$PASEO_HOME/fixture-node-env-override")" = user-defined
test "$(cat "$PASEO_HOME/fixture-custom-env")" = coordinated
test "$(cat "$PASEO_HOME/fixture-path")" = "$EXPECTED_PATH"
jq -e '.daemon.mcp.enabled == true' "$PASEO_HOME/fixture-config.json" >/dev/null
printf 'scenario=managed-settings-before-server path=%s mode=%s inodeBefore=%s inodeAfter=%s config=%s\n' "$PASEO_HOME/config.json" "$(stat -c %a "$PASEO_HOME/config.json")" "$beforeManagedInode" "$afterManagedInode" "$(jq -c . "$PASEO_HOME/fixture-config.json")" >>"$evidenceFile"
printf 'scenario=server-fixture argv=%s PASEO_NODE_ENV=%s NODE_ENV=%s PASEO_TEST_ENV=%s PATH=%s\n' "$(cat "$PASEO_HOME/fixture-argv")" "$(cat "$PASEO_HOME/fixture-node-env")" "$(cat "$PASEO_HOME/fixture-node-env-override")" "$(cat "$PASEO_HOME/fixture-custom-env")" "$(cat "$PASEO_HOME/fixture-path")" >>"$evidenceFile"

jq '.daemon.mcp.enabled = false' "$PASEO_HOME/config.json" >"$TMPDIR/mutated-config.json"
mv "$TMPDIR/mutated-config.json" "$PASEO_HOME/config.json"
jq -e '.daemon.mcp.enabled == false' "$PASEO_HOME/config.json" >/dev/null
"$MAIN_RUNNER"
jq -e '.daemon.mcp.enabled == true' "$PASEO_HOME/config.json" >/dev/null
printf 'scenario=restart-reset config=%s\n' "$(jq -c . "$PASEO_HOME/config.json")" >>"$evidenceFile"

printf '%s\n' 'symlink target stays untouched' >"$PASEO_HOME/target.json"
rm "$PASEO_HOME/config.json"
ln -s "$PASEO_HOME/target.json" "$PASEO_HOME/config.json"
"$MAIN_RUNNER"
test ! -L "$PASEO_HOME/config.json"
test -f "$PASEO_HOME/config.json"
test "$(cat "$PASEO_HOME/target.json")" = 'symlink target stays untouched'
test "$(stat -c %a "$PASEO_HOME/config.json")" = 600
jq -e '.daemon.mcp.enabled == true' "$PASEO_HOME/config.json" >/dev/null
printf 'scenario=symlink-replaced target=%s targetContent=%s destinationRegular=%s mode=%s\n' "$PASEO_HOME/target.json" "$(cat "$PASEO_HOME/target.json")" "$(test ! -L "$PASEO_HOME/config.json" && echo true)" "$(stat -c %a "$PASEO_HOME/config.json")" >>"$evidenceFile"

cp "$evidenceFile" "$out"
rm -rf -- "$PASEO_HOME"
trap - EXIT
