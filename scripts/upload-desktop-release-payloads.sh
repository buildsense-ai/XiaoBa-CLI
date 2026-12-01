#!/usr/bin/env bash
set -euo pipefail

# Desktop upload recovery (Linux or Windows WSL, with gh, jq and AWS CLI v2):
# 1. Let the stuck release job end or cancel its run. Check that no other desktop
#    release is publishing this tag, and wait for the cancellation to finish.
# 2. With your TOS AWS profile and optional HTTPS_PROXY in the current shell, run
#      AWS_PROFILE=tos-release bash scripts/upload-desktop-release-payloads.sh --from-run v1.2.3 RUN_ID
#    Use the original Desktop Release CD run ID from the Actions URL. This
#    downloads its four desktop artifacts and writes only versioned payloads to
#    github-hk. The proxy and AWS profile come from your shell.
# 3. After the upload succeeds, rerun the command printed for that run's release
#    job. Actions reuses the build artifacts and the matching objects, checks
#    Guangzhou replication and public hashes, then publishes latest*.yml and
#    GitHub Release. Worker publication remains in Actions.
# See docs/CD_RELEASE.md for the full recovery procedure.

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# CI and local recovery use the same artifact names, paths and key mapping.
artifact_names=(windows-release linux-release macos-release-x64 macos-release-arm64)
artifact_dirs=(release-win release-linux release-mac/x64 release-mac/arm64)
metadata_names=(latest.yml latest-linux.yml latest-mac.yml latest-mac.yml)
key_prefixes=(update update update/macos-x64 update/macos-arm64)
cache_control='public, max-age=31536000, immutable'

collect_payloads() {
  local index="$1"
  shift
  local directory="${artifact_dirs[$index]}"
  local suffix file
  local -a matches
  test -f "$directory/${metadata_names[$index]}" || {
    echo "Missing update metadata: $directory/${metadata_names[$index]}" >&2
    return 1
  }
  for suffix in "$@"; do
    matches=("$directory"/*-"$suffix")
    if [[ "${#matches[@]}" -ne 1 || ! -f "${matches[0]}" ]]; then
      echo "Expected one $directory/*-$suffix payload" >&2
      return 1
    fi
    file="${matches[0]}"
    if [[ -n "$local_version" && "${file##*/}" != *-"$local_version"-* ]]; then
      echo "Payload name does not match v$local_version: $file" >&2
      return 1
    fi
    payloads+=("$file")
    keys+=("${key_prefixes[$index]}/${file##*/}")
  done
}

verify_recovery_run() {
  local run latest_tag published
  run="$(gh run view "$run_id" --repo "$repo" --json status,event,headBranch,workflowName,jobs)"
  release_job="$(jq -er --arg tag "$tag" '
    select(.workflowName == "Desktop Release CD" and .status == "completed")
    | select((.event == "push" and .headBranch == $tag) or
             (.event == "workflow_dispatch" and .headBranch == "main"))
    | .jobs[] | select(.name == "release" and (.conclusion == "failure" or .conclusion == "cancelled"))
    | .databaseId
  ' <<<"$run")" || {
    echo 'Use a completed Desktop Release CD run with a failed or cancelled release job.' >&2
    return 1
  }
  latest_tag="$(gh api --paginate "repos/$repo/tags?per_page=100" --jq '.[].name' |
    awk '/^v[0-9]+\.[0-9]+\.[0-9]+$/' | sort -V | tail -n 1)"
  if [[ "$tag" != "$latest_tag" ]]; then
    echo "Can only recover the latest stable tag ($latest_tag)" >&2
    return 1
  fi
  published="$(gh api --paginate "repos/$repo/releases?per_page=100" \
    --jq '.[] | select(.draft == false) | .tag_name')"
  if grep -Fxq -- "$tag" <<<"$published"; then
    echo "Release $tag is already public" >&2
    return 1
  fi
}

mode="${1:-}"
local_version=''
case "$mode" in
  --verify|--ci)
    [[ "$#" -eq 1 ]]
    ;;
  --from-run)
    if [[ "$#" -ne 3 || ! "$2" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ || ! "$3" =~ ^[1-9][0-9]*$ ]]; then
      echo 'Usage: upload-desktop-release-payloads.sh --from-run vX.Y.Z RUN_ID' >&2
      exit 2
    fi
    repo='buildsense-ai/XiaoBa-CLI'
    tag="$2"
    run_id="$3"
    local_version="${tag#v}"
    TOS_SOURCE_BUCKET='github-hk'
    TOS_SOURCE_REGION='cn-hongkong'
    for tool in aws jq gh; do
      command -v "$tool" >/dev/null || {
        echo "Install $tool in this shell before starting recovery." >&2
        exit 1
      }
    done
    verify_recovery_run
    artifact_root="$(mktemp -d)"
    trap 'rm -rf -- "$artifact_root"' EXIT
    cd -- "$artifact_root"
    for index in "${!artifact_names[@]}"; do
      gh run download "$run_id" --repo "$repo" --name "${artifact_names[$index]}" --dir "${artifact_dirs[$index]}"
      # A main-dispatched run has main as its headBranch. Verify the version
      # carried by the original packages before writing to the release bucket.
      if ! awk -v version="$local_version" '
        { sub(/\r$/, ""); if ($0 == "version: " version) found = 1 }
        END { exit !found }
      ' "${artifact_dirs[$index]}/${metadata_names[$index]}"; then
        echo "Update metadata for ${artifact_names[$index]} does not match $tag" >&2
        exit 1
      fi
    done
    verify_recovery_run
    ;;
  *)
    echo 'Usage: upload-desktop-release-payloads.sh --from-run vX.Y.Z RUN_ID' >&2
    exit 2
    ;;
esac

payloads=()
keys=()
collect_payloads 0 win.exe win.exe.blockmap
collect_payloads 1 linux.AppImage linux.deb
collect_payloads 2 x64.dmg x64.dmg.blockmap x64.zip x64.zip.blockmap
collect_payloads 3 arm64.dmg arm64.dmg.blockmap arm64.zip arm64.zip.blockmap
if [[ "$mode" == --verify ]]; then
  exit 0
fi

export AWS_EC2_METADATA_DISABLED=true
export AWS_MAX_ATTEMPTS="${AWS_MAX_ATTEMPTS:-3}"
export AWS_REQUEST_CHECKSUM_CALCULATION="${AWS_REQUEST_CHECKSUM_CALCULATION:-when_required}"
endpoint="https://tos-s3-${TOS_SOURCE_REGION:?}.volces.com"
bucket="${TOS_SOURCE_BUCKET:?}"
if [[ "$mode" == --ci ]]; then
  : > replicated-keys.txt
  : > replicated-sizes.tsv
fi
for index in "${!payloads[@]}"; do
  file="${payloads[$index]}"
  key="${keys[$index]}"
  bash "$script_dir/upload-tos-release-file.sh" "$file" "$bucket" "$key" "$endpoint" "$cache_control" --reuse-existing
  if [[ "$mode" == --ci ]]; then
    # Reused and newly uploaded objects both go through replication and CDN checks.
    sha256="$(sha256sum < "$file")"
    printf '%s\n' "$key" >> replicated-keys.txt
    printf '%s\t%s\t%s\n' "$key" "$(stat --format='%s' "$file")" "${sha256%% *}" >> replicated-sizes.tsv
  fi
done
if [[ "$mode" == --from-run ]]; then
  printf '\nResume publication with: gh run rerun --repo %s --job %s\n' "$repo" "$release_job"
fi
