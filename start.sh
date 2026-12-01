#!/bin/bash
set -e

# Load environment variables from .env if present
if [ -f "$(dirname "$0")/.env" ]; then
  export $(grep -v '^#' "$(dirname "$0")/.env" | xargs)
fi

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
echo "[start.sh] Root dir: $ROOT_DIR"

echo "[start.sh] Starting Node.js backend on port ${PORT:-3001}..."
cd "$ROOT_DIR"
node server/src/index.js &
NODE_PID=$!
echo "[start.sh] Node.js PID: $NODE_PID"

cleanup() {
  echo "[start.sh] Shutting down..."
  kill $NODE_PID 2>/dev/null
  exit 0
}
trap cleanup SIGTERM SIGINT

wait $NODE_PID
echo "[start.sh] Node.js exited."