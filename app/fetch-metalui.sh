#!/bin/bash
# Puts MetalUI (the app's UI library, MIT, https://metalui.dev) in app/.metalui at a fixed version, with
# patches/metalui-<version>.patch applied. Why not a plain SwiftPM URL dependency:
#   - 0.5.1 does not compile with Swift 6.3 (one expression in MetalConnector.swift times out the type checker);
#   - SwiftPM's Bundle.module only looks for the resource bundle at the .app root, which code signing refuses,
#     so the patch makes MetalUI look in Contents/Resources first.
# Drop the patch once upstream fixes both. Safe to run again: it does nothing when the right version is there.
set -euo pipefail
cd "$(dirname "$0")"
VERSION=0.5.1
DIR=.metalui
PATCH="patches/metalui-$VERSION.patch"
STAMP="$DIR/.agentama-version"
if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$VERSION+$(shasum "$PATCH" | cut -c1-12)" ]; then exit 0; fi
rm -rf "$DIR"
git -c advice.detachedHead=false clone -q --depth 1 --branch "v$VERSION" https://github.com/vijayksingh/metalui "$DIR"
git -C "$DIR" apply "$PWD/$PATCH"
echo "$VERSION+$(shasum "$PATCH" | cut -c1-12)" > "$STAMP"
echo "MetalUI $VERSION in $DIR"
