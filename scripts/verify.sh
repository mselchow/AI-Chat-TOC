#!/usr/bin/env bash
set -euo pipefail

git ls-files -z '*.js' | xargs -0 -n 1 node --check
node --test scripts/test-*.js
pwsh -NoProfile -File ./build.ps1
unzip -t firefox.zip
python3 scripts/check-firefox-package.py firefox.zip
sha256sum firefox.zip
