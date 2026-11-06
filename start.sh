#!/bin/sh
set -eu
cd -- "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
mkdir -p data
state_file=data/server-process.pid

# /proc start time prevents a stale PID file from matching a reused PID.
if [ -f "$state_file" ]; then
    read -r server_pid started < "$state_file"
    if [ -r "/proc/$server_pid/stat" ] &&
       [ "$(awk '{print $22}' "/proc/$server_pid/stat")" = "$started" ]; then
        echo "Server is already running (PID $server_pid)."
        exit 0
    fi
fi
if [ ! -x .venv/bin/python ]; then
    echo 'Missing .venv. Follow the installation steps in README.md.' >&2
    exit 1
fi
nohup .venv/bin/python -m videoreplicator serve --no-browser \
    > data/server.stdout.log 2> data/server.stderr.log < /dev/null &
server_pid=$!
if [ -r "/proc/$server_pid/stat" ]; then
    printf '%s %s\n' "$server_pid" "$(awk '{print $22}' "/proc/$server_pid/stat")" > "$state_file"
fi
sleep 2
if ! kill -0 "$server_pid" 2>/dev/null; then
    rm -f -- "$state_file"
    echo 'Server exited. Check data/server.stderr.log.' >&2
    exit 1
fi
echo "Server started (PID $server_pid): http://127.0.0.1:8765"
echo 'Logs: data/server.stdout.log and data/server.stderr.log'
