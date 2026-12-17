#!/usr/bin/env bash
set -eu
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
opts=(); cmd=()
while (($#)); do
  case "$1" in
    --long|--haiku|--no-haiku|--full) opts+=("$1"); shift;;
    --timeout|--run-id|--gates) [[ $# -ge 2 ]] || { echo "Missing value: $1" >&2; exit 125; }; opts+=("$1" "$2"); shift 2;;
    --) shift; cmd=("$@"); break;;
    -*) echo "Unknown option: $1 (use -- before command)" >&2; exit 125;;
    *) cmd=("$@"); break;;
  esac
done
if ((${#cmd[@]} != 1)); then echo 'Provide one quoted test command.' >&2; exit 125; fi
if command -v python3 >/dev/null 2>&1; then py=python3; else py=python; fi
exec "$py" "$here/workflow.py" run --shell bash "${opts[@]}" "--cmd=${cmd[0]}"
