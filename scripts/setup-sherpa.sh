#!/bin/sh
set -eu
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
archive=${1:-"$temp/model.tar.bz2"}
if [ -z "${1:-}" ]; then
  curl -fL --retry 2 https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.12.23/sherpa-onnx-wasm-simd-v1.12.23-en-asr-zipformer.tar.bz2 -o "$archive"
fi
echo "216f7329c99a515a32bf941e9b70b269bacfd1fb1888b7dcd321311b1735215c  $archive" | shasum -a 256 -c -
tar -xjf "$archive" -C "$temp" --strip-components=2
node "$(dirname "$0")/split-sherpa.js" "$temp" "${2:-demo/public/sherpa}"
