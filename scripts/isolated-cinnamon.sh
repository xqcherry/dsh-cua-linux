#!/bin/bash
# Opt-in integration check. Requires Xvfb or Xtigervnc, Cinnamon, xauth and dbus-run-session.
set -euo pipefail
cd "$(dirname "$0")/.."
private=$(mktemp -d)
export HOME="$private" DISPLAY=":$((1000 + RANDOM))"
export XAUTHORITY="$private/.Xauthority" XDG_RUNTIME_DIR="$private/run"
cleanup() {
  if [[ -n ${server:-} ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" || true
  fi
  rm -rf -- "$private"
}
trap cleanup EXIT
mkdir -m700 "$XDG_RUNTIME_DIR"
test ! -e "/tmp/.X11-unix/X${DISPLAY#:}"
touch "$XAUTHORITY"
xauth add "$DISPLAY" . "$(mcookie)"
options=()
if [[ ${1:-} == --no-xtest ]]; then options=(-extension XTEST); fi
if command -v Xvfb >/dev/null; then
  backend=(Xvfb "$DISPLAY" -screen 0 1024x768x24)
else
  # No TCP RFB listener; keep the VNC socket inside the private directory.
  backend=(Xtigervnc "$DISPLAY" -rfbport -1 -localhost -rfbunixpath "$private/vnc.sock"
    -geometry 1024x768 -depth 24)
fi
"${backend[@]}" "${options[@]}" -auth "$XAUTHORITY" -nolisten tcp -noreset &
server=$!
for i in {1..50}; do
  kill -0 "$server"
  if xdpyinfo >/dev/null 2>&1; then break; fi
  sleep .1
done
kill -0 "$server"
if [[ ${1:-} == --no-xtest ]]; then
  CUA_PRIVATE_DISPLAY="$DISPLAY" node scripts/check-x11-read.mjs
  exit
fi
mkdir "$private/services"
if [[ ${1:-} != --no-atspi && -f /usr/share/dbus-1/services/org.a11y.Bus.service ]]; then
  cp /usr/share/dbus-1/services/org.a11y.Bus.service "$private/services/"
fi
sed "s|<standard_session_servicedirs />|<servicedir>$private/services</servicedir>|" /usr/share/dbus-1/session.conf > "$private/bus.conf"
env -i BENCH_SERVER="${backend[0]}" PATH="$PATH" HOME="$HOME" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
  XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" XDG_SESSION_TYPE=x11 XDG_CURRENT_DESKTOP=X-Cinnamon \
  GSETTINGS_BACKEND=memory LIBGL_ALWAYS_SOFTWARE=1 LANG=C.UTF-8 CUA_PRIVATE_DISPLAY="$DISPLAY" \
  dbus-run-session --config-file="$private/bus.conf" -- bash -ec '
    cinnamon --replace >"$HOME/cinnamon.log" 2>&1 &
    wm=$!
    trap "kill -KILL $wm 2>/dev/null || true; wait $wm || true" EXIT
    for i in {1..100}; do
      kill -0 "$wm"
      if xprop -root _NET_SUPPORTING_WM_CHECK | grep -q "window id #"; then
        sleep 2
        if [[ ${1:-} == --xed ]]; then
          node scripts/check-xed.mjs
        elif [[ ${1:-} == --2048 ]]; then
          node scripts/check-2048-desktop.mjs
        elif [[ ${1:-} == --bench-2048 ]]; then
          node scripts/bench-2048-desktop.mjs --runs="${2:-20}" --out="${3:-benchmark-results}"
        else
          node scripts/check-idle.mjs
          node scripts/check-takeover.mjs
        fi
        exit
      fi
      sleep .1
    done
    exit 1
  ' bash "$@"
