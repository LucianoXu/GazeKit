#!/bin/bash
# Serve the GazeKit demo on localhost (camera access needs a secure context) and open it in Chrome.
cd "$(dirname "$0")" || exit 1
PORT="${1:-8792}"
python3 Server.py "$PORT" >/dev/null 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null' EXIT
sleep 0.5
open -a "Google Chrome" "http://localhost:$PORT/"
echo "Serving on http://localhost:$PORT/  (Ctrl-C to stop)"
wait $SERVER
