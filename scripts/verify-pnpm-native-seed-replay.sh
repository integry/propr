#!/usr/bin/env bash
# Explicitly opt-in, test-only local acceptance. Never downloads, installs on
# the host, pulls an image, mounts a host path, or touches a production runner.
set -euo pipefail

if [[ "${PROPR_PNPM_NATIVE_REPLAY_ACCEPTANCE:-}" != 1 ]]; then
  echo 'Opt in with PROPR_PNPM_NATIVE_REPLAY_ACCEPTANCE=1; provide the preverified private pnpm 10.12.1 tarball.'
  exit 2
fi
if [[ $# != 1 || ! -f "$1" ]]; then
  echo 'SKIP (77): exact pre-acquired pnpm 10.12.1 artifact absent; no download attempted.'
  exit 77
fi

tool="$1"
image='sha256:d0a16be756b6ec6658aecb8b7bcf87fa6c7d0d7fcc6ca53ad14bb49a4c90bdd7'
repo_digest='node@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392'
expected_sha512='8N2oWA8O6UgcXHmh2Se5Fk8sR46QmSrSaLuyRlpzaYQ5HWMz0sMnkTV4soBK8zR0ylVLopwEqLEwYKcXZ1rjrA=='
expected_sha1='4bd977ce548dc9fcd1ca0c62838c55646cea6847'
[[ ! -L "$tool" && "$(stat -c '%u %a %s %h' -- "$tool")" == "$(id -u) 600 4591911 1" ]] || {
  echo 'Refused: tooling must be the exact-size owner-only regular artifact, not a link.'
  exit 1
}
tool="$(realpath -e -- "$tool")"
[[ "$(openssl dgst -sha512 -binary "$tool" | base64 -w0)" == "$expected_sha512" && "$(sha1sum -- "$tool" | cut -d' ' -f1)" == "$expected_sha1" ]] || {
  echo 'Refused: official tooling integrity mismatch.'
  exit 1
}

docker_bin="$(command -v docker || true)"
if [[ -z "$docker_bin" ]]; then echo 'SKIP (77): local Docker absent.'; exit 77; fi
docker_config="$(mktemp -d)"
chmod 700 "$docker_config"
container_id=''
docker_local() {
  env -i PATH=/usr/bin:/bin HOME="$docker_config" DOCKER_CONFIG="$docker_config"     "$docker_bin" --host unix:///var/run/docker.sock "$@"
}
cleanup() {
  local result=$?
  trap - EXIT
  if [[ -n "$container_id" ]]; then
    if docker_local rm -f "$container_id" >/dev/null; then
      echo 'Disposable acceptance container removed.'
    else
      echo 'Acceptance cleanup failed for the exact disposable container; inspect it before another run.' >&2
      result=1
    fi
  fi
  # Only the fresh isolated Docker CLI config directory created by this script.
  rm -rf -- "$docker_config"
  exit "$result"
}
trap cleanup EXIT
if ! cached="$(docker_local image inspect --format '{{.Id}}|{{.Architecture}}' "$image" 2>/dev/null)"; then
  echo 'SKIP (77): exact cached base image/local daemon unavailable; no pull attempted.'
  exit 77
fi
[[ "$cached" == "$image|amd64" ]] || { echo 'Refused: cached image ID/platform differs from the accepted fixture pin.'; exit 1; }
docker_local image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image" | grep -Fx "$repo_digest" >/dev/null || {
  echo 'Refused: exact cached official repo digest not present.'
  exit 1
}
script_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
new_id="$(docker_local create --pull=never --interactive --network none --read-only --user 1000:1000 \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 768m --memory-swap 768m --cpus 1 \
  --tmpfs /scratch:rw,nosuid,nodev,noexec,size=256m,nr_inodes=20000,uid=1000,gid=1000,mode=0700 \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777 \
  --label propr.replay-acceptance=synthetic-pnpm-10.12.1 \
  --entrypoint /usr/bin/env "$image" -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/scratch LANG=C.UTF-8 PROPR_PNPM_NATIVE_FIXTURE=1 \
  /usr/local/bin/node -e "$(cat "$script_dir/pnpm-native-replay-acceptance.cjs")")"
[[ "$new_id" =~ ^[0-9a-f]{64}$ ]] || { echo 'Refused: daemon returned no immutable disposable container ID.'; exit 1; }
container_id="$new_id"
actual="$(docker_local inspect --format '{{.Image}}|{{.HostConfig.NetworkMode}}|{{.HostConfig.ReadonlyRootfs}}|{{json .HostConfig.Binds}}|{{.Config.User}}|{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}|{{.HostConfig.PidsLimit}}|{{.HostConfig.NanoCpus}}' "$container_id")"
[[ "$actual" == "$image|none|true|null|1000:1000|805306368|805306368|64|1000000000" ]] || {
  echo 'Refused: actual disposable container isolation/resource configuration differs.'
  exit 1
}
[[ "$(docker_local inspect --format '{{json .HostConfig.CapDrop}}|{{json .HostConfig.SecurityOpt}}' "$container_id")" == '["ALL"]|["no-new-privileges"]' ]] || {
  echo 'Refused: actual capability/privilege configuration differs.'
  exit 1
}
[[ "$(docker_local inspect --format '{{index .HostConfig.Tmpfs "/scratch"}}' "$container_id")" == 'rw,nosuid,nodev,noexec,size=256m,nr_inodes=20000,uid=1000,gid=1000,mode=0700' ]] || {
  echo 'Refused: actual scratch tmpfs configuration differs.'
  exit 1
}
printf 'Disposable container configuration verified: %s\n' "$actual"
timeout --signal=TERM --kill-after=5s 120s env -i PATH=/usr/bin:/bin HOME="$docker_config" DOCKER_CONFIG="$docker_config" \
  "$docker_bin" --host unix:///var/run/docker.sock start -a -i "$container_id" < "$tool"
