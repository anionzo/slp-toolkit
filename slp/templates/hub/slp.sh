#!/usr/bin/env bash
# slp.sh of an SLP hub (Supervision): a thin wrapper, the real CLI lives in the toolkit.
# Copy this file to the root of the hub (chmod +x). No absolute paths:
#   - SLP_HOME = the folder of this file (the hub); set SLP_HOME_FIXED=1 to keep an SLP_HOME you set yourself.
#   - The toolkit is looked up in: $SLP_TOOLKIT, <hub>/toolkit (git submodule), <hub>/../slp-toolkit.
# Update the toolkit: git submodule update --remote toolkit
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -z "${SLP_HOME_FIXED:-}" ] || [ -z "${SLP_HOME:-}" ]; then export SLP_HOME="$here"; fi
for d in "${SLP_TOOLKIT:-}" "$here/toolkit" "$(dirname "$here")/slp-toolkit"; do
  if [ -n "$d" ] && [ -f "$d/slp.sh" ]; then exec bash "$d/slp.sh" "$@"; fi
done
echo "SLP toolkit not found. Run 'git submodule update --init toolkit' in $here, or set SLP_TOOLKIT." >&2
exit 1
