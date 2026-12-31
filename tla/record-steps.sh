#!/bin/sh
# Runs the tests that write down each step of the factory line, one file for each run, in tla/factory/steps.
set -eu
cd "$(dirname "$0")/.."
rm -rf tla/factory/steps
TLA_DIR="$PWD/tla" npx vitest run tests/factory-line.test.ts
