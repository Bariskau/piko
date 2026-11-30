#!/bin/sh
set -eu
media=$(cd "$(dirname "$0")" && pwd)
/bin/sh "$media/.payload/install.sh" --offline
echo "Choose Show extension folder, then load that folder in Chrome > Extensions > Developer mode > Load unpacked."
cd "$HOME"
exec "$HOME/.local/bin/piko"
