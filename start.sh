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

# Apply idempotent database schema DDL without seeding or modifying demo records.
echo "[start.sh] Applying database schema migrations..."
SCHEMA_ONLY=true node "$ROOT_DIR/server/neon_init.js"
echo "[start.sh] Database schema ready."

# Start Python ML service on localhost:8000 (internal, not exposed externally)
# Use PYTHON_PORT=8000 explicitly so Python doesn't grab Railway's PORT=8080.
echo "[start.sh] Starting Python analytics service on localhost:8000..."
cd "$ROOT_DIR/python-service"
PYTHON_PORT=8000 gunicorn --bind 0.0.0.0:8000 --workers 1 --worker-class gthread --threads 4 --timeout 210 --graceful-timeout 30 --access-logfile - --error-logfile - app:app &
PYTHON_PID=$!
echo "[start.sh] Python PID: $PYTHON_PID"

# Wait for Python to be ready
echo "[start.sh] Waiting for Python service to be ready (up to 60s)..."
PYTHON_READY=0
for i in $(seq 1 60); do
  if ! kill -0 $PYTHON_PID 2>/dev/null; then
      echo "[start.sh] WARNING: Python process died before becoming ready. ML features will return 503."
  fi
  if python3 -c "import urllib.request; urllib.request.urlopen('http://localhost:8000/health', timeout=2)" > /dev/null 2>&1; then
    echo "[start.sh] Python service ready after ${i}s."
    PYTHON_READY=1
    break
  fi
  sleep 1
done

if [ $PYTHON_READY -eq 0 ]; then
  echo "[start.sh] WARNING: Python service not ready, continuing anyway (ML features will return 503)"
fi

cd "$ROOT_DIR"
echo "[start.sh] Starting Node.js backend on port ${PORT:-3001}..."
cd "$ROOT_DIR"
node server/src/index.js &
NODE_PID=$!
echo "[start.sh] Node.js PID: $NODE_PID"

cleanup() {
  echo "[start.sh] Shutting down..."
  kill $PYTHON_PID $NODE_PID 2>/dev/null
  exit 0
}
trap cleanup SIGTERM SIGINT

wait $NODE_PID
echo "[start.sh] Node.js exited."