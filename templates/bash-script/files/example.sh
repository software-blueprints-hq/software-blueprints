#!/usr/bin/env bash
# Packs a folder into a dated .tar.gz file.
set -euo pipefail # stop on a failed command, an unset variable or a failure inside a pipe

usage() {
  cat <<HELP
Usage: $(basename "$0") [options] FOLDER

Packs FOLDER into a dated .tar.gz file.

  -o, --output DIR   where to put the file (default: current folder)
  -n, --dry-run      show what would happen, and change nothing
  -h, --help         show this help
HELP
}

log() { printf '%s\n' "$*" >&2; } # messages go to stderr, so stdout holds only the result
die() {
  log "Error: $*"
  exit 1
}

output=.
dry_run=false
folder=

while (($# > 0)); do
  case $1 in
    -o | --output)
      (($# > 1)) || die "$1 needs a value"
      output=$2
      shift 2
      ;;
    -n | --dry-run)
      dry_run=true
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) die "unknown option: $1 (try --help)" ;;
    *)
      [[ -z $folder ]] || die "only one folder is allowed"
      folder=${1%/}
      shift
      ;;
  esac
done

[[ -n $folder ]] || die "no folder given (try --help)"
[[ -d $folder ]] || die "not a folder: $folder"
[[ -d $output ]] || die "not a folder: $output"
command -v tar >/dev/null || die "tar is not installed"

target=$output/$(basename "$folder")-$(date +%Y-%m-%d).tar.gz
[[ ! -e $target ]] || die "already exists: $target"

if $dry_run; then
  log "Would create $target"
  exit 0
fi

# Write to a temporary file first, so a failure never leaves half a result. It is removed on every exit.
temp=$(mktemp "$output/.tmp.XXXXXX")
trap 'rm -f "$temp"' EXIT

tar -czf "$temp" -C "$(dirname "$folder")" "$(basename "$folder")"
mv "$temp" "$target"
printf '%s\n' "$target"
