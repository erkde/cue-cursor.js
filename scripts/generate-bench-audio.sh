#!/bin/sh
set -eu

script_file=${1:-benchmarks/scripts/default.txt}
output_dir=${2:-benchmarks/fixtures}
voice=${VOICE:-}
rate=${RATE:-165}

if ! command -v say >/dev/null 2>&1 || ! command -v afconvert >/dev/null 2>&1; then
  echo "This helper uses macOS 'say' and 'afconvert' to generate synthetic speech." >&2
  echo "On other platforms, place any TTS .wav/.mp3/.m4a file in $output_dir or pick one in the browser." >&2
  exit 1
fi

if [ ! -f "$script_file" ]; then
  echo "Script file not found: $script_file" >&2
  exit 1
fi

mkdir -p "$output_dir"
base=$(basename "$script_file" | sed 's/\.[^.]*$//')
voice_slug=$(printf '%s' "${voice:-default}" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '-' | sed 's/^-//;s/-$//')
output_file="$output_dir/${base}-${voice_slug}-${rate}wpm.wav"

temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
aiff="$temp/speech.aiff"

if [ -n "$voice" ]; then
  say -v "$voice" -r "$rate" -f "$script_file" -o "$aiff"
else
  say -r "$rate" -f "$script_file" -o "$aiff"
fi

afconvert -f WAVE -d LEI16@16000 -c 1 "$aiff" "$output_file"
size=$(wc -c < "$output_file" | tr -d ' ')
if [ "$size" -le 8192 ]; then
  rm -f "$output_file"
  echo "Generated audio was empty ($size bytes). Run this command in a normal macOS terminal with Speech Synthesis available." >&2
  exit 1
fi
echo "Generated synthetic benchmark audio: $output_file ($size bytes)"
