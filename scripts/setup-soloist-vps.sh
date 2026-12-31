#!/usr/bin/env bash
set -euo pipefail

# Prepares a Debian/Ubuntu VPS (ARM64 / aarch64 or x86_64) for the official
# Spotify Soloist backend with a headless virtual audio device:
#   - installs pulseaudio + pulseaudio-utils (only if missing)
#   - starts a user PulseAudio daemon that does not exit when idle
#   - loads a null sink named "gmod_radio_sink" and makes it the default sink
#   - verifies "gmod_radio_sink.monitor" exists for parec capture
#   - prints instructions for installing the Soloist binary and API key
#
# Safe to re-run: every step checks current state before changing anything.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SINK_NAME="gmod_radio_sink"
SINK_DESCRIPTION="GModRadio"

info() { echo "[setup-soloist] $*"; }
warn() { echo "[setup-soloist] WARN: $*" >&2; }
fail() { echo "[setup-soloist] ERROR: $*" >&2; exit 1; }

ARCH="$(uname -m)"
case "${ARCH}" in
  aarch64|arm64) SOLOIST_ARCH="arm64" ;;
  x86_64|amd64)  SOLOIST_ARCH="x64" ;;
  *)             SOLOIST_ARCH="unknown (${ARCH})" ;;
esac

if [[ "$(uname -s)" != "Linux" ]]; then
  warn "This helper targets Debian/Ubuntu Linux VPSes; detected $(uname -s)."
  warn "Continuing anyway, but apt-get / PulseAudio steps may not apply."
fi

# ---------------------------------------------------------------------------
# 1. Ensure pulseaudio and parec (pulseaudio-utils) are installed
# ---------------------------------------------------------------------------
needs_pulseaudio=""
needs_utils=""

if ! command -v pulseaudio >/dev/null 2>&1; then
  needs_pulseaudio="pulseaudio"
fi
if ! command -v parec >/dev/null 2>&1; then
  needs_utils="pulseaudio-utils"
fi

if [[ -n "${needs_pulseaudio}" || -n "${needs_utils}" ]]; then
  packages=()
  [[ -n "${needs_pulseaudio}" ]] && packages+=("${needs_pulseaudio}")
  [[ -n "${needs_utils}" ]] && packages+=("${needs_utils}")
  APT_CMD="sudo apt-get update && sudo apt-get install -y ${packages[*]}"

  info "Missing packages: ${packages[*]}"
  info "Install command: ${APT_CMD}"

  if [[ "$(id -u)" -eq 0 ]]; then
    info "Running as root, installing with apt-get..."
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y "${packages[@]}"
  elif command -v sudo >/dev/null 2>&1; then
    info "Installing with sudo..."
    sudo apt-get update
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y "${packages[@]}"
  else
    fail "sudo is not available. Run this command manually, then re-run this script: ${APT_CMD}"
  fi
else
  info "pulseaudio and parec are already installed."
fi

command -v pulseaudio >/dev/null 2>&1 || fail "pulseaudio is still not on PATH."
command -v pactl >/dev/null 2>&1 || fail "pactl is still not on PATH."
command -v parec >/dev/null 2>&1 || fail "parec is still not on PATH."

# ---------------------------------------------------------------------------
# 2. Start the user PulseAudio daemon (do not exit when idle)
# ---------------------------------------------------------------------------
if pulseaudio --check >/dev/null 2>&1; then
  info "PulseAudio daemon is already running."
else
  info "Starting PulseAudio daemon (exit-idle-time=-1)..."
  pulseaudio --start --exit-idle-time=-1
  # Give the daemon a moment to create its control socket.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    pulseaudio --check >/dev/null 2>&1 && break
    sleep 0.2
  done
  pulseaudio --check >/dev/null 2>&1 || fail "PulseAudio failed to start. Try running 'pulseaudio --start --exit-idle-time=-1 -v'."
fi

# ---------------------------------------------------------------------------
# 3. Load the persistent null sink named gmod_radio_sink
# ---------------------------------------------------------------------------
if pactl list short sinks 2>/dev/null | awk '{print $2}' | grep -qx "${SINK_NAME}"; then
  info "Null sink '${SINK_NAME}' is already loaded."
else
  info "Loading null sink '${SINK_NAME}'..."
  pactl load-module module-null-sink \
    "sink_name=${SINK_NAME}" \
    "sink_properties=device.description=${SINK_DESCRIPTION}" >/dev/null
  info "Null sink '${SINK_NAME}' loaded."
fi

# Make it the default sink (idempotent: setting the same default is harmless).
pactl set-default-sink "${SINK_NAME}"
pactl set-sink-mute "${SINK_NAME}" 0 || true
pactl set-sink-volume "${SINK_NAME}" 100% || true
info "Default sink set to '${SINK_NAME}' (unmuted, 100% volume)."

# ---------------------------------------------------------------------------
# 4. Verify the monitor source exists
# ---------------------------------------------------------------------------
MONITOR="${SINK_NAME}.monitor"
if pactl list short sources 2>/dev/null | awk '{print $2}' | grep -qx "${MONITOR}"; then
  pactl set-source-mute "${MONITOR}" 0 || true
  pactl set-source-volume "${MONITOR}" 100% || true
  info "Monitor source '${MONITOR}' is available (unmuted, 100% volume)."
else
  fail "Monitor source '${MONITOR}' was not found. Check 'pactl list short sources' and 'pactl list short sinks'."
fi

# ---------------------------------------------------------------------------
# 5. Print Soloist installation instructions
# ---------------------------------------------------------------------------
cat <<EOF

PulseAudio headless audio is ready.

  Architecture : ${ARCH} (Soloist binary: ${SOLOIST_ARCH})
  Default sink : ${SINK_NAME}
  Capture source: ${MONITOR}
  Environment  : SOLOIST_AUDIO_CAPTURE=auto (or "parec")

Next steps for Spotify Soloist:
  1. Download the official Soloist binary for your architecture (${SOLOIST_ARCH}) from:
       https://developer.spotify.com/documentation/soloist/tutorials/getting-started
     Place it at:
       ${REPO_ROOT}/bin/soloist
     and make it executable:
       chmod +x ${REPO_ROOT}/bin/soloist

  2. Create a Soloist API key at https://developer.spotify.com/documentation/soloist
     and either paste it into Admin Panel -> Backend -> Spotify Soloist, or run:
       echo "\$KEY" | ${REPO_ROOT}/bin/soloist setup-api-key --data-dir ${REPO_ROOT}/data/soloist

  3. In /admin, switch the Backend to "Spotify Soloist".
     Note: Soloist builds expire after 90 days (re-download when needed), and
     the initial account pairing must be done from a LAN / local browser session.

  4. If you already paired Soloist on another machine, copy its data directory
     (e.g. ${REPO_ROOT}/data/soloist) to this VPS before starting playback.

  5. If you run Soloist yourself (not managed by this app), set:
       SOLOIST_EXTERNAL=true
       SOLOIST_WS_HOST=127.0.0.1
       SOLOIST_WS_PORT=9090
     SOLOIST_PATH defaults to ./bin/soloist when not set.
EOF
