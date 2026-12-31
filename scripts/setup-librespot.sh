#!/usr/bin/env bash
set -euo pipefail

# Builds the latest go-librespot (with device_auth + /auth/code support)
# into <repo>/bin/go-librespot.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
BIN_DIR="${REPO_ROOT}/bin"
OUTPUT_BIN="${BIN_DIR}/go-librespot"
LIBRESPOT_REPO="https://github.com/devgianlu/go-librespot.git"
LIBRESPOT_REF="${LIBRESPOT_REF:-master}"

OS_NAME="$(uname -s)"

missing_tools=()
missing_libs=()

need_tool() {
  local tool="$1"
  if ! command -v "${tool}" >/dev/null 2>&1; then
    missing_tools+=("${tool}")
  fi
}

need_pkg() {
  local pkg="$1"
  local label="$2"
  if command -v pkg-config >/dev/null 2>&1; then
    if ! pkg-config --exists "${pkg}" >/dev/null 2>&1; then
      missing_libs+=("${label}")
    fi
  else
    missing_libs+=("${label}")
  fi
}

need_tool go
need_tool git
need_tool pkg-config

if ! command -v pkg-config >/dev/null 2>&1; then
  missing_libs+=("libogg" "libvorbis" "flac" "mpg123")
  if [[ "${OS_NAME}" == "Linux" ]]; then
    missing_libs+=("alsa")
  fi
else
  need_pkg ogg "libogg"
  need_pkg vorbis "libvorbis"
  need_pkg flac "flac"
  need_pkg libmpg123 "mpg123"
  if [[ "${OS_NAME}" == "Linux" ]]; then
    need_pkg alsa "alsa"
  fi
fi

if [[ ${#missing_tools[@]} -gt 0 || ${#missing_libs[@]} -gt 0 ]]; then
  echo "Missing prerequisites for building go-librespot:" >&2
  if [[ ${#missing_tools[@]} -gt 0 ]]; then
    echo "  Tools: ${missing_tools[*]}" >&2
  fi
  if [[ ${#missing_libs[@]} -gt 0 ]]; then
    echo "  Libraries: ${missing_libs[*]}" >&2
  fi
  echo "" >&2

  if [[ "${OS_NAME}" == "Darwin" ]]; then
    echo "Install them on macOS with Homebrew:" >&2
    echo "" >&2
    echo "  brew install go git pkg-config libogg libvorbis flac mpg123" >&2
    echo "" >&2
  else
    echo "Install them on Debian/Ubuntu with apt:" >&2
    echo "" >&2
    echo "  sudo apt-get update && sudo apt-get install -y build-essential git golang-go pkg-config libogg-dev libvorbis-dev libflac-dev libmpg123-dev libasound2-dev ca-certificates" >&2
    echo "" >&2
  fi
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gmod-librespot-build.XXXXXX")"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

echo "Cloning go-librespot (${LIBRESPOT_REF})..."
git clone --depth 1 --branch "${LIBRESPOT_REF}" "${LIBRESPOT_REPO}" "${TMP_DIR}/go-librespot"

echo "Building go-librespot..."
(
  cd "${TMP_DIR}/go-librespot"
  CGO_ENABLED=1 go build -v -o "${OUTPUT_BIN}" ./cmd/daemon
)

chmod +x "${OUTPUT_BIN}"
echo ""
echo "Installed go-librespot to ${OUTPUT_BIN}"
"${OUTPUT_BIN}" --version || true
echo ""
echo "The app auto-detects ./bin/go-librespot, or set LIBRESPOT_PATH explicitly."
echo "Start the app with: npm run build && npm start"
