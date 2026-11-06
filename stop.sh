#!/bin/sh
set -eu
cd -- "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
state_file=data/server-process.pid
if [ ! -f "$state_file" ]; then
    echo 'No server started by these scripts is running.'
    exit 0
fi
read -r server_pid started < "$state_file"
case "$server_pid" in
    ''|*[!0-9]*|0|1) echo 'Invalid server PID.' >&2; exit 1 ;;
esac
if [ ! -r "/proc/$server_pid/stat" ] ||
   [ "$(awk '{print $22}' "/proc/$server_pid/stat")" != "$started" ]; then
    rm -f -- "$state_file"
    echo 'Server is no longer running; removed stale PID file.'
    exit 0
fi
kill -TERM "$server_pid"
remaining=30
while kill -0 "$server_pid" 2>/dev/null; do
    if [ "$remaining" -eq 0 ]; then
        echo 'Shutdown is still pending. Retry stop.sh later.' >&2
        exit 1
    fi
    sleep 1
    remaining=$((remaining - 1))
done
rm -f -- "$state_file"
echo 'Server stopped.'
