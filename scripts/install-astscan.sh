#!/usr/bin/env bash
# Install the pinned astscan release (mizchi/astscan, not on npm) into <dir>.
#
# The archive's SHA256 is checked against the hashes pinned below, not only
# against the release's own SHA256SUMS, which would come from the same place
# as the archive. To move to a new release, update `version` and every hash
# from that release's SHA256SUMS.
#
# Usage: scripts/install-astscan.sh <dir>   (then put <dir> on PATH)
set -euo pipefail

version=0.1.1
dest=${1:?usage: install-astscan.sh <dir>}

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-gnu; sha=fe19fb128655140b0ba5cb8a89c21743ed181bbe6da31bca181cb096d370dfbe ;;
  Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-gnu; sha=0f3b4d6b4e3a137dd0be13cc821ab8c5c6cbd185f6144120d127455743c090f6 ;;
  Darwin-arm64) target=aarch64-apple-darwin; sha=602bf8b30a993f9ea8bee1ea47651e76addb601bda9fb6134580b56dc501fb56 ;;
  Darwin-x86_64) target=x86_64-apple-darwin; sha=addd46ec9527af58c004edfcc2769d9b9afc9fd0d7f62d38003b1b08a5dea1ce ;;
  *)
    echo "install-astscan: no pinned astscan $version build for $(uname -s)-$(uname -m)" >&2
    exit 2
    ;;
esac

archive="astscan-$target.tar.gz"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

curl -fsSL --retry 3 -o "$work/$archive" "https://github.com/mizchi/astscan/releases/download/v$version/$archive"
if command -v sha256sum >/dev/null; then
  echo "$sha  $work/$archive" | sha256sum -c -
else
  echo "$sha  $work/$archive" | shasum -a 256 -c -
fi
tar -xzf "$work/$archive" -C "$work"
mkdir -p "$dest"
install -m 755 "$work/astscan" "$dest/astscan"

actual=$("$dest/astscan" --version)
if [ "$actual" != "astscan $version" ]; then
  echo "install-astscan: expected astscan $version, got $actual" >&2
  exit 1
fi
echo "$actual installed to $dest/astscan"
