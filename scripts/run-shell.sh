#!/bin/sh
# Try the OpenSpace 3D desktop on any Linux machine without installing anything:
# starts the shell server and opens it in your browser (it talks to your real system).
cd "$(dirname "$0")/.."
python3 shell/server/openspace-shell.py &
PID=$!
trap 'kill $PID' EXIT INT TERM
sleep 0.5
URL=http://127.0.0.1:7777/
if command -v chromium >/dev/null; then chromium --app="$URL"
elif command -v google-chrome >/dev/null; then google-chrome --app="$URL"
else xdg-open "$URL"; echo "Press Ctrl+C to stop."; wait $PID
fi
