#!/bin/sh
# Starts Humblebrag on this computer only.
cd "$(dirname "$0")" || exit 1
command -v uv >/dev/null || { echo "uv is required: https://docs.astral.sh/uv/"; exit 1; }
PORT="${PORT:-8791}"
curl -fs -m 2 http://127.0.0.1:11434/api/version >/dev/null || echo "Note: Ollama is not running yet. Start it with: ollama serve"
if lsof -tnP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port $PORT is already in use. Pick another one, for example: PORT=8792 ./run.sh"
  exit 1
fi
echo "Humblebrag: http://localhost:$PORT"
exec uv run --no-dev uvicorn app.main:app --host 127.0.0.1 --port "$PORT"
