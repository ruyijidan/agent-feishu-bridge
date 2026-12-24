#!/usr/bin/env bash
set -euo pipefail

export HOME="${HOME:-/root}"
export PATH="$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

thread="${AGY_THREAD_ID:?Missing AGY_THREAD_ID}"
agy="${AGY_BIN:-$HOME/.local/bin/agy}"
tmux="${TMUX_BIN:-tmux}"
socket="${AGY_TMUX_SOCKET:-agent-feishu-agy}"
name="${AGY_TMUX_SESSION:-agy}"
workdir="${AGY_CWD:-$HOME}"
background=()
if [[ "${1:-}" == "--background" ]]; then background=(-d); fi

if "$tmux" -L "$socket" has-session -t "$name" 2>/dev/null; then
  if (( ${#background[@]} )); then exit 0; fi
  exec "$tmux" -L "$socket" attach -t "$name"
fi

if ! "$agy" conversations list --limit 0 | awk -v id="$thread" '$1==id && /[[:space:]]idle[[:space:]]/ {ready=1} END {exit !ready}'; then
  echo '目标 AGY 会话尚未空闲退出（可能正在其他终端打开），请先在该终端执行 /feishu-bind 或退出后再启动。' >&2
  exit 1
fi

exec "$tmux" -L "$socket" new-session "${background[@]}" -s "$name" -c "$workdir" \
  "$agy" --conversation "$thread" --dangerously-skip-permissions -i "/feishu-bind"
