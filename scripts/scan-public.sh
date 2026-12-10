#!/usr/bin/env bash
# Privacy scan for a public source tree; the rules live in scan-public.mjs.
# Usage: scan-public.sh <directory> [--repo <git dir>] [--public-repo owner/name] [--json] [--print-allow]
# Exit: 0 clean, 1 findings, 2 only warnings that need a human look, 64 usage error.

set -euo pipefail
exec node "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/scan-public.mjs" "$@"
