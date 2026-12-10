#!/usr/bin/env bash
set -euo pipefail
here="$(cd -- "$(dirname -- "$0")" && pwd)"
preset=qwen4-35b-iq2s
if [[ "$#" -gt 0 && "$1" == --preset ]]; then
    preset="$2"
    shift 2
fi
case "$preset" in
    qwen4-35b-iq2s)
        exec bash "$here/autodl_oneclick_setup.sh" "$@"
        ;;
    qwen2.5-7b-vllm|qwen3-30b-a3b-llamacpp|ollama-generic) ;;
    *)
        printf 'Unknown preset: %s (supported: qwen4-35b-iq2s, qwen2.5-7b-vllm, qwen3-30b-a3b-llamacpp, ollama-generic)\n' "$preset" >&2
        exit 2
        ;;
esac
if [[ $# != 0 ]]; then
    printf 'This preset takes no extra arguments\n' >&2
    exit 2
fi
config="$(python3 - "$here/presets/$preset.json" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as infile:
    preset = json.load(infile)
for key in ("model", "artifact", "context", "port"):
    print(preset.get(key, ""))
PY
)"
mapfile -t values <<< "$config"
model="${values[0]}"
artifact="${values[1]}"
context="${values[2]}"
port="${LLAMA_PORT:-${values[3]}}"
case "$preset" in
    qwen2.5-7b-vllm)
        exec vllm serve "$model" --host 127.0.0.1 --port "$port" --max-model-len "$context"
        ;;
    qwen3-30b-a3b-llamacpp)
        exec llama-server -hf "$model:$artifact" --host 127.0.0.1 --port "$port" -c "$context" -ngl 99 -fa on
        ;;
    ollama-generic)
        export OLLAMA_HOST="127.0.0.1:$port" OLLAMA_CONTEXT_LENGTH="$context"
        printf 'In another shell run: OLLAMA_HOST=%s ollama pull %s\n' "$OLLAMA_HOST" "${OLLAMA_MODEL:-$model}"
        exec ollama serve
        ;;
esac
