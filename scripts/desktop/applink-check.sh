#!/usr/bin/env bash
# Starts a packaged build, then launches it again with a stutastic-planner://
# link, as the browser does when it hands sign-in back (desktop browser
# sign-in, 2026-12-02). Passes when the link reached the running Planner,
# which writes the link's scheme://host (never its query) to
# PLANNER_APPLINK_MARKER, and no second Planner was left running.
#
#   scripts/desktop/applink-check.sh <command> [args...]
#
# Runs under a virtual display and its own session bus, which the app's
# single-instance hand-over uses.
set -uo pipefail

marker="$(mktemp -u)"
export PLANNER_APPLINK_MARKER="$marker"
export APPLINK='stutastic-planner://signin?state=smoketestsmoketest&error=cancelled'

timeout 90 xvfb-run -a dbus-run-session -- bash -c '
  set -uo pipefail
  # A locked keyring makes the app wait on an unlock prompt, and while it
  # waits it cannot take the second launch'"'"'s link. A desktop session
  # unlocks the keyring at login; here it has to be done by hand.
  echo | gnome-keyring-daemon --unlock --components=secrets > /dev/null
  "$@" > /tmp/applink-first.log 2>&1 &
  first=$!
  sleep 15
  if ! kill -0 "$first" 2>/dev/null; then
    echo "::error::$* exited before the link check"
    cat /tmp/applink-first.log
    exit 1
  fi
  # The second launch hands its link to the running Planner and exits.
  timeout 20 "$@" "$APPLINK" > /tmp/applink-second.log 2>&1
  echo "second launch exited with $?"
  for _ in $(seq 20); do
    if [ "$(cat "$PLANNER_APPLINK_MARKER" 2>/dev/null)" = "stutastic-planner://signin" ]; then
      break
    fi
    sleep 1
  done
  status=0
  got="$(cat "$PLANNER_APPLINK_MARKER" 2>/dev/null || true)"
  if [ "$got" != "stutastic-planner://signin" ]; then
    echo "::error::the link did not reach the running Planner (marker: ${got:-none})"
    cat /tmp/applink-first.log /tmp/applink-second.log
    status=1
  fi
  # By the executable itself: the .deb starts it through a symlink with
  # another name, and an AppImage through its own runtime.
  count=0
  for proc in /proc/[0-9]*; do
    if [ "$(basename "$(readlink "$proc/exe" 2>/dev/null)")" = planner ]; then
      count=$((count + 1))
    fi
  done
  if [ "$count" != "1" ]; then
    echo "::error::expected one Planner process, found ${count:-0}"
    status=1
  fi
  kill "$first" 2>/dev/null || true
  [ "$status" -eq 0 ] && echo "The link reached the running Planner: $got"
  exit "$status"
' _ "$@"
