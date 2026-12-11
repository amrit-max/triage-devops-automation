#!/bin/bash

set -e

cleanup() {
  kill "$engine_pid" ${web_pid:+"$web_pid"} 2>/dev/null || true
  wait 2>/dev/null || true
}

echo "Starting FastAPI backend..."
cd /app/ai-engine
export PORT=5000 HOST=127.0.0.1
uvicorn server:app --host "$HOST" --port "$PORT" &
engine_pid=$!
trap cleanup EXIT
trap 'exit 0' TERM INT

deadline=$((SECONDS + 120))
until curl --noproxy '*' --fail --silent --max-time 2 http://127.0.0.1:5000/health >/dev/null; do
  if ! kill -0 "$engine_pid" 2>/dev/null || (( SECONDS >= deadline )); then
    echo "FastAPI backend failed to become ready." >&2
    exit 1
  fi
  sleep 1
done

echo "FastAPI backend is ready. Starting Next.js..."
cd /app
export PORT=7860 AI_ENGINE_URL=http://127.0.0.1:5000
node node_modules/next/dist/bin/next start &
web_pid=$!

wait -n "$engine_pid" "$web_pid"

