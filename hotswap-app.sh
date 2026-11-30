#!/usr/bin/env bash
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
exec bun "$DIR/bin/hotswap.mjs" app "$@"
