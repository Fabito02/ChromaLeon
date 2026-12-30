#!/bin/sh
# Run from any directory. Uses a private session bus, settings and catalog.
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp" XDG_DATA_HOME="$tmp/data" XDG_CACHE_HOME="$tmp/cache"
export GSETTINGS_SCHEMA_DIR="$tmp" GSETTINGS_BACKEND=memory
export GIO_USE_VFS=local
glib-compile-schemas --strict --targetdir="$tmp" schemas
mkdir -p "$XDG_DATA_HOME/waywallen"
touch "$tmp/image.png" "$tmp/preview.gif"
sqlite3 "$XDG_DATA_HOME/waywallen/waywallen-v2.db" <<SQL
CREATE TABLE library(id INTEGER PRIMARY KEY, path TEXT);
CREATE TABLE item(id INTEGER PRIMARY KEY, library_id INTEGER, type TEXT, path TEXT, preview_path TEXT);
INSERT INTO library VALUES (1, '$tmp');
INSERT INTO item VALUES (1, 1, 'image', 'image.png', NULL),
                        (2, 1, 'scene', 'scene.pkg', 'preview.gif'),
                        (3, 1, 'video', 'movie.mp4', 'preview.gif'),
                        (4, 1, 'web', 'project', 'preview.gif');
SQL
if command -v ffmpeg >/dev/null; then
  ffmpeg -nostdin -loglevel error -f lavfi -i color=c=blue:s=64x64 \
    -t 2 -c:v mpeg4 "$tmp/movie.mp4"
fi
dbus-run-session -- timeout 15 gjs -m tests/waywallen.js
