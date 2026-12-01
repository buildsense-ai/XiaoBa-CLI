#!/usr/bin/env bash
set -euo pipefail

file="$1"
bucket="$2"
key="$3"
endpoint="$4"
cache_control="$5"
shift 5

size="$(stat --format='%s' "$file")"
sha256="$(sha256sum < "$file")"
sha256="${sha256%% *}"
object="s3://${bucket}/${key}"

# CRT can wait for a response beyond the CLI's read timeout. The release job
# selects the classic client and lets each request retry before retrying a file.
aws_options=(--endpoint-url "$endpoint" --cli-connect-timeout 30 --cli-read-timeout 180)

verify_uploaded_file() {
  aws s3api head-object --bucket "$bucket" --key "$key" "${aws_options[@]}" --output json |
    jq -e --argjson size "$size" --arg sha256 "$sha256" --arg cache "$cache_control" \
      '.ContentLength == $size and .Metadata.sha256 == $sha256 and .CacheControl == $cache' >/dev/null
}

# Only versioned desktop payloads opt in. The mutable latest*.yml files still
# go through the normal publish step. A HEAD hit alone does not prove identity.
if [[ "${1:-}" == --reuse-existing ]]; then
  shift
  if verify_uploaded_file 2>/dev/null; then
    echo "Reusing verified TOS object $object ($size bytes)"
    exit 0
  fi
fi

for attempt in 1 2 3 4 5; do
  echo "Uploading $object ($size bytes, attempt $attempt/5)"
  if ! aws s3 cp "$file" "$object" "${aws_options[@]}" \
    --cache-control "$cache_control" --metadata "sha256=$sha256" --only-show-errors "$@"; then
    echo "::warning::Upload command failed for $object. Checking whether TOS committed it."
  fi
  if verify_uploaded_file; then
    echo "Verified TOS object $object ($size bytes)"
    exit 0
  fi
  echo "::warning::Upload verification failed for $object (attempt $attempt/5)"
  if [ "$attempt" -lt 5 ]; then
    sleep $((attempt * 15))
  fi
done
exit 1
