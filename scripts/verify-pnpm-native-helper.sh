#!/usr/bin/env bash
# Opt-in local synthetic acceptance of the actual dedicated helper image.
# No download/pull, global install/tag, user bind mount, or production run.
set -euo pipefail
if [[ "${PROPR_PNPM_NATIVE_HELPER_ACCEPTANCE:-}" != 1 ]]; then echo 'Opt in with PROPR_PNPM_NATIVE_HELPER_ACCEPTANCE=1 and the preverified private pnpm tarball.'; exit 2; fi
if [[ $# != 1 || ! -f "$1" ]]; then echo 'SKIP (77): pre-acquired exact pnpm tool absent.'; exit 77; fi
base='sha256:d0a16be756b6ec6658aecb8b7bcf87fa6c7d0d7fcc6ca53ad14bb49a4c90bdd7'
repo='node@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392'
sha512='8N2oWA8O6UgcXHmh2Se5Fk8sR46QmSrSaLuyRlpzaYQ5HWMz0sMnkTV4soBK8zR0ylVLopwEqLEwYKcXZ1rjrA=='
sha1='4bd977ce548dc9fcd1ca0c62838c55646cea6847'
tool="$1"
[[ ! -L "$tool" && "$(stat -c '%u %a %s %h' -- "$tool")" == "$(id -u) 600 4591911 1" ]] || { echo 'Refused: tooling must be exact-size owner-only regular artifact.'; exit 1; }
[[ "$(openssl dgst -sha512 -binary "$tool" | base64 -w0)" == "$sha512" && "$(sha1sum -- "$tool" | cut -d' ' -f1)" == "$sha1" ]] || { echo 'Refused: pinned tooling hash mismatch.'; exit 1; }
script_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
root="$(cd -- "$script_dir/.." && pwd -P)"
node_bin="${PROPR_NATIVE_TEST_NODE:-$(command -v node || true)}"
docker_bin="$(command -v docker || true)"
if [[ -z "$node_bin" || -z "$docker_bin" || ! -x "$root/node_modules/.bin/esbuild" || ! -d "$root/node_modules/tsx" ]]; then echo 'SKIP (77): local lock-matched tooling or Docker absent.'; exit 77; fi
[[ "$("$root/node_modules/.bin/esbuild" --version)" == 0.27.1 ]] || { echo 'Refused: local esbuild version differs from lock pin.'; exit 1; }
work="$(mktemp -d)"
chmod 700 "$work"
mkdir -m 700 "$work/docker" "$work/context" "$work/fixture"
image=''; import_image=''; consumer_image=''; container=''; preexisting=''
fixture_id="$(basename "$work")"
docker_local() { env -i PATH=/usr/bin:/bin HOME="$work/docker" DOCKER_CONFIG="$work/docker" DOCKER_BUILDKIT=0 "$docker_bin" --host unix:///var/run/docker.sock "$@"; }
remove_container() {
  [[ -z "$container" ]] || { docker_local rm -f "$container" >/dev/null && container=''; }
}
cleanup() {
  local result=$?
  trap - EXIT
  if ! remove_container; then echo 'Exact fixture container cleanup failed.' >&2; result=1; fi
  if [[ -z "$consumer_image" && -f "$work/consumer-image-id" ]]; then consumer_image="$(cat "$work/consumer-image-id")"; fi
  if [[ "$consumer_image" =~ ^sha256:[0-9a-f]{64}$ && "$consumer_image" != "$base" ]] && ! grep -Fxq "$consumer_image" <<< "$preexisting"; then
    if [[ "$(docker_local image inspect --format '{{index .Config.Labels "propr.replay-fixture"}}' "$consumer_image")" == "$fixture_id" ]] && docker_local image rm "$consumer_image" >/dev/null; then echo 'Exact newly built untagged consumer image removed.'; else echo 'Exact consumer image cleanup failed.' >&2; result=1; fi
  fi
  if [[ -z "$image" && -f "$work/image-id" ]]; then image="$(cat "$work/image-id")"; fi
  if [[ "$image" =~ ^sha256:[0-9a-f]{64}$ && "$image" != "$base" ]] && ! grep -Fxq "$image" <<< "$preexisting"; then
    local remaining_images
    if ! remaining_images="$(docker_local image ls -aq --no-trunc)"; then echo 'Exact fixture image inventory unavailable.' >&2; result=1
    elif ! grep -Fxq "$image" <<< "$remaining_images"; then echo 'Exact helper image already absent after consumer removal.'
    elif [[ "$(docker_local image inspect --format '{{index .Config.Labels "propr.replay-fixture"}}' "$image")" == "$fixture_id" ]] && docker_local image rm "$image" >/dev/null; then echo 'Exact newly built untagged helper image removed.'; else echo 'Exact fixture image cleanup failed.' >&2; result=1; fi
  fi
  if [[ -z "$import_image" && -f "$work/import-image-id" ]]; then import_image="$(cat "$work/import-image-id")"; fi
  if [[ "$import_image" =~ ^sha256:[0-9a-f]{64}$ && "$import_image" != "$base" ]] && ! grep -Fxq "$import_image" <<< "$preexisting"; then
    if [[ "$(docker_local image inspect --format '{{index .Config.Labels "propr.replay-fixture"}}' "$import_image")" == "$fixture_id" ]] && docker_local image rm "$import_image" >/dev/null; then echo 'Exact newly built untagged importer image removed.'; else echo 'Exact importer image cleanup failed.' >&2; result=1; fi
  fi
  if [[ -f "$work/fixture/retain-fixture-registry" ]]; then echo "Preserved private synthetic fixture registry for owned-volume recovery: $work" >&2; result=1; else rm -rf -- "$work"; fi
  exit "$result"
}
trap cleanup EXIT
if ! cached="$(docker_local image inspect --format '{{.Id}}|{{.Architecture}}' "$base" 2>/dev/null)"; then echo 'SKIP (77): exact cached base/daemon absent; no pull attempted.'; exit 77; fi
[[ "$cached" == "$base|amd64" ]] && docker_local image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$base" | grep -Fx "$repo" >/dev/null || { echo 'Refused: exact cached official base pin mismatch.'; exit 1; }
preexisting="$(docker_local image ls -aq --no-trunc)"
cp -- "$tool" "$work/context/pnpm.tgz"
cp -- "$script_dir/pnpm-native-helper/Dockerfile" "$work/context/"
(cd "$root" && "$root/node_modules/.bin/esbuild" scripts/pnpm-native-replay-helper.ts --bundle --platform=node --format=cjs --target=node22 --banner:js='#!/usr/local/bin/node' --outfile="$work/context/replay.cjs")
helper_digest="$(sha256sum "$work/context/replay.cjs" | cut -d' ' -f1)"
[[ "$helper_digest" =~ ^[0-9a-f]{64}$ ]]
# Legacy builder resolves the already verified local immutable image ID. No
# registry frontend, cache import, repo build context, or network in RUN.
docker_local build --network none --pull=false --no-cache --force-rm --label "propr.replay-fixture=$fixture_id" --iidfile "$work/image-id" "$work/context"
image="$(cat "$work/image-id")"
[[ "$image" =~ ^sha256:[0-9a-f]{64}$ && "$image" != "$base" && "$(docker_local image inspect --format '{{.Id}}|{{.Architecture}}' "$image")" == "$image|amd64" ]]
printf 'Fixture helper image: %s; bundled executable SHA256: %s\n' "$image" "$helper_digest"
(cd "$root" && "$node_bin" --import tsx scripts/pnpm-native-helper-fixture.ts generate "$work/fixture")
create() {
  local created
  created="$(docker_local create --pull=never --interactive --network none --read-only --user 1000:1000 \
    --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 1536m --memory-swap 1536m --cpus 1 \
    --tmpfs /scratch:rw,nosuid,nodev,noexec,size=1024m,nr_inodes=150000,uid=1000,gid=1000,mode=0700 \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777 --label propr.replay-acceptance=synthetic-native-helper \
    --entrypoint /usr/bin/env "$image" -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/scratch/home USER=node LOGNAME=node LANG=C.UTF-8 CI=true \
    COREPACK_ENABLE_NETWORK=0 NPM_CONFIG_USERCONFIG=/dev/null NPM_CONFIG_GLOBALCONFIG=/dev/null npm_config_ignore_scripts=true \
    npm_config_manage_package_manager_versions=false npm_config_update_notifier=false npm_config_audit=false npm_config_fund=false \
    npm_config_verify_store_integrity=true npm_config_fetch_retries=0 npm_config_fetch_timeout=10000 npm_config_registry=http://127.0.0.1:17381 \
    /opt/propr/pnpm-replay/bin/replay --protocol=propr-pnpm-native-replay-v1)"
  [[ "$created" =~ ^[0-9a-f]{64}$ ]]
  container="$created"
  [[ "$(docker_local inspect --format '{{.Image}}|{{.HostConfig.NetworkMode}}|{{.HostConfig.ReadonlyRootfs}}|{{json .HostConfig.Binds}}|{{.Config.User}}|{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}|{{.HostConfig.PidsLimit}}|{{.HostConfig.NanoCpus}}|{{json .HostConfig.CapDrop}}|{{json .HostConfig.SecurityOpt}}' "$container")" == "$image|none|true|null|1000:1000|1610612736|1610612736|64|1000000000|[\"ALL\"]|[\"no-new-privileges\"]" ]]
  docker_local inspect --format '{{json .HostConfig}}' "$container" | python3 -c 'import json,sys; h=json.load(sys.stdin); assert not any(h.get(k) for k in ("Binds","Mounts","VolumesFrom","Privileged","Devices","DeviceRequests"))'
  docker_local inspect --format '{{json .Mounts}}' "$container" | python3 -c 'import json,sys; assert not json.load(sys.stdin)'
  [[ "$(docker_local inspect --format '{{index .HostConfig.Tmpfs "/scratch"}}|{{index .HostConfig.Tmpfs "/tmp"}}' "$container")" == 'rw,nosuid,nodev,noexec,size=1024m,nr_inodes=150000,uid=1000,gid=1000,mode=0700|rw,nosuid,nodev,noexec,size=16m,mode=1777' ]]
}
run() {
  # Known tiny fixture output, independently cap actual host bytes and time.
  timeout --signal=TERM --kill-after=5s 180s env -i PATH=/usr/bin:/bin HOME="$work/docker" DOCKER_CONFIG="$work/docker" \
    "$docker_bin" --host unix:///var/run/docker.sock start -a -i "$container" < "$1" | head -c 1048577 > "$2"
}
daemon_digest="$(docker_local info --format '{{.ID}}' | tr -d '\n' | sha256sum | cut -d' ' -f1)"
create
helper_container="$container"
run "$work/fixture/input.bin" "$work/fixture/output.bin"
[[ "$(stat -c %s "$work/fixture/output.bin")" -le 1048576 ]]
(cd "$root" && "$node_bin" --import tsx scripts/pnpm-native-helper-fixture.ts verify "$work/fixture")
[[ "$(docker_local inspect --format '{{.State.ExitCode}}' "$container")" == 0 ]]
remove_container
[[ -z "$(docker_local ps -aq --filter "id=$helper_container")" ]]
# A missing terminal byte is not accepted even if all earlier framing is valid.
head -c -1 "$work/fixture/input.bin" > "$work/fixture/truncated.bin"
create
if run "$work/fixture/truncated.bin" "$work/fixture/rejected.bin"; then echo 'Truncated input unexpectedly accepted.'; exit 1; fi
[[ ! -s "$work/fixture/rejected.bin" ]] && [[ "$(docker_local inspect --format '{{.State.ExitCode}}' "$container")" != 0 ]]
remove_container
printf 'Actual dedicated native helper accepted exact prepared fixture; truncated input refused with no output.\n'

if [[ "${PROPR_PNPM_NATIVE_VOLUME_ACCEPTANCE:-}" == 1 ]]; then
  mkdir -m 700 "$work/import-context"
  cp -- "$script_dir/pnpm-native-importer/Dockerfile" "$work/import-context/"
  (cd "$root" && "$root/node_modules/.bin/esbuild" scripts/pnpm-native-seed-importer.ts --bundle --platform=node --format=cjs --target=node22 --banner:js='#!/usr/local/bin/node' --outfile="$work/import-context/import-seed.cjs")
  importer_digest="$(sha256sum "$work/import-context/import-seed.cjs" | cut -d' ' -f1)"
  docker_local build --network none --pull=false --no-cache --force-rm --label "propr.replay-fixture=$fixture_id" --iidfile "$work/import-image-id" "$work/import-context"
  import_image="$(cat "$work/import-image-id")"
  [[ "$import_image" =~ ^sha256:[0-9a-f]{64}$ && "$import_image" != "$base" && "$(docker_local image inspect --format '{{.Id}}|{{.Architecture}}' "$import_image")" == "$import_image|amd64" ]]
  printf 'Fixture importer image: %s; executable SHA256: %s\n' "$import_image" "$importer_digest"
  if [[ "${PROPR_PNPM_NATIVE_CONSUMER_ACCEPTANCE:-}" == 1 ]]; then
    mkdir -m 700 "$work/consumer-context"
    printf 'FROM %s\nUSER 0:0\nCOPY propr-pnpm-seed-consumer.cjs /opt/propr/propr-pnpm-seed-consumer.cjs\nRUN chown 0:0 /opt/propr/propr-pnpm-seed-consumer.cjs && chmod 0444 /opt/propr/propr-pnpm-seed-consumer.cjs\nUSER 1000:1000\n' "$image" > "$work/consumer-context/Dockerfile"
    cp "$script_dir/propr-pnpm-seed-consumer.cjs" "$work/consumer-context/"
    docker_local build --network none --pull=false --no-cache --force-rm --label "propr.replay-fixture=$fixture_id" --iidfile "$work/consumer-image-id" "$work/consumer-context"
    consumer_image="$(cat "$work/consumer-image-id")"
    [[ "$consumer_image" =~ ^sha256:[0-9a-f]{64}$ && "$consumer_image" != "$base" && "$(docker_local image inspect --format '{{.Id}}|{{.Architecture}}' "$consumer_image")" == "$consumer_image|amd64" ]]
  fi
  (cd "$root" && "$node_bin" --import tsx scripts/pnpm-native-volume-fixture.ts "$work/fixture" "$docker_bin" "$work/docker" "$image" "$helper_digest" "$helper_container" "$daemon_digest" "$import_image" "$importer_digest" "$consumer_image")
fi
