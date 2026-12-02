#!/bin/bash
set -e

# Load environment variables from .env if present (don't override existing env vars)
if [ -f "$(dirname "$0")/.env" ]; then
  while IFS='=' read -r key value; do
    # Skip comments and empty lines
    [[ "$key" =~ ^# ]] && continue
    [[ -z "$key" ]] && continue
    # Only set if not already set in environment
    if [ -z "${!key:-}" ]; then
      export "$key=$value"
    fi
  done < "$(dirname "$0")/.env"
fi

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
echo "[start.sh] Root dir: $ROOT_DIR"

# Start Python ML service on internal container port 8000 (not exposed externally)
# Use PYTHON_PORT=8000 explicitly so Python doesn't grab Railway's PORT=8080.
echo "[start.sh] Starting internal Python analytics service on port 8000..."
cd "$ROOT_DIR/python-service"
PYTHON_PORT=8000 gunicorn app:app --bind 0.0.0.0:8000 --workers 1 --worker-class gthread --threads 2 --timeout 240 --graceful-timeout 30 --access-logfile - --error-logfile - &
PYTHON_PID=$!
echo "[start.sh] Python PID: $PYTHON_PID"

# Wait for Python to be ready
echo "[start.sh] Waiting for Python service to be ready (up to 60s)..."
PYTHON_READY=0
for i in $(seq 1 60); do
  if ! kill -0 "$PYTHON_PID" 2>/dev/null; then
      echo "[start.sh] ERROR: Python process exited before becoming ready."
      wait "$PYTHON_PID" || true
      exit 1
  fi
  if python3 -c "import urllib.request; urllib.request.urlopen('http://localhost:8000/health', timeout=2)" > /dev/null 2>&1; then
    echo "[start.sh] Python service ready after ${i}s."
    PYTHON_READY=1
    break
  fi
  sleep 1
done

if [ "$PYTHON_READY" -eq 0 ]; then
  echo "[start.sh] ERROR: Python service did not become ready within 60 seconds; refusing to start Node."
  kill "$PYTHON_PID" 2>/dev/null || true
  wait "$PYTHON_PID" 2>/dev/null || true
  exit 1
fi

cd "$ROOT_DIR"
echo "[start.sh] Starting Node.js backend on port ${PORT:-3001}..."
cd "$ROOT_DIR"
node server/src/index.js &
NODE_PID=$!
echo "[start.sh] Node.js PID: $NODE_PID"

cleanup() {
  echo "[start.sh] Shutting down..."
  kill "$PYTHON_PID" "$NODE_PID" 2>/dev/null || true
  wait "$PYTHON_PID" 2>/dev/null || true
  wait "$NODE_PID" 2>/dev/null || true
  exit 0
}
trap cleanup SIGTERM SIGINT

set +e
wait -n "$PYTHON_PID" "$NODE_PID"
CHILD_STATUS=$?
set -e
echo "[start.sh] ERROR: A supervised service exited unexpectedly (status $CHILD_STATUS); stopping the sibling process."
kill "$PYTHON_PID" "$NODE_PID" 2>/dev/null || true
wait "$PYTHON_PID" 2>/dev/null || true
wait "$NODE_PID" 2>/dev/null || true
exit 1