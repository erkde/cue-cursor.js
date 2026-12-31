#!/bin/sh
set -eu
commit=388ffb2eb7d3ba39d9c6b39272f2d6a47b1dc454
base="https://raw.githubusercontent.com/dkaraush/tinyasr/$commit"
source_dir=${1:-}
destination=${2:-demo/public/tinyasr}

temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
mkdir -p "$temp/web" "$temp/models"

if [ -n "$source_dir" ]; then
  cp "$source_dir/web/tinyasr.wasm" "$temp/web/tinyasr.wasm"
  cp "$source_dir/web/tinyasr-relaxed.wasm" "$temp/web/tinyasr-relaxed.wasm"
  cp "$source_dir/models/silero_vad.onnx.gz" "$temp/models/silero_vad.onnx.gz"
  cp "$source_dir/models/en-ru-uk.tzf.gz" "$temp/models/en-ru-uk.tzf.gz"
else
  curl -fL --retry 2 "$base/web/tinyasr.wasm" -o "$temp/web/tinyasr.wasm"
  curl -fL --retry 2 "$base/web/tinyasr-relaxed.wasm" -o "$temp/web/tinyasr-relaxed.wasm"
  curl -fL --retry 2 "$base/models/silero_vad.onnx.gz" -o "$temp/models/silero_vad.onnx.gz"
  curl -fL --retry 2 "$base/models/en-ru-uk.tzf.gz" -o "$temp/models/en-ru-uk.tzf.gz"
fi

shasum -a 256 -c - <<EOF
feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7  $temp/web/tinyasr.wasm
02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d  $temp/web/tinyasr-relaxed.wasm
4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13  $temp/models/silero_vad.onnx.gz
5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53  $temp/models/en-ru-uk.tzf.gz
EOF

node "$(dirname "$0")/split-tinyasr.js" "$temp" "$destination"
