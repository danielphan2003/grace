#!/bin/sh
# Install a prebuilt Grace CLI + PWA release tarball from GitHub Releases.
#
#   curl -fsSL https://raw.githubusercontent.com/danielphan2003/grace/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/danielphan2003/grace/main/install.sh | sh -s -- --version v0.2.0
set -eu

REPO="${GRACE_REPO:-danielphan2003/grace}"
VERSION="${GRACE_VERSION:-latest}"
PREFIX="${GRACE_INSTALL_PREFIX:-${HOME}/.local}"
BIN_DIR=""

usage() {
  cat <<'EOF'
Install prebuilt Grace CLI binary and bundled PWA assets.

Usage: install.sh [options]

Options:
  --version <tag>   Release tag to install (default: latest, or $GRACE_VERSION)
  --prefix <dir>    Install prefix (default: ~/.local; installs <prefix>/bin/grace)
  --dir <bin_dir>   Install binary directly to <bin_dir>
  --repo <owner/repo>
                    GitHub repository (default: danielphan2003/grace)
  -h, --help        Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || { echo "install.sh: missing value for --version" >&2; exit 2; }
      VERSION="$2"
      shift 2
      ;;
    --prefix)
      [ "$#" -ge 2 ] || { echo "install.sh: missing value for --prefix" >&2; exit 2; }
      PREFIX="$2"
      shift 2
      ;;
    --dir)
      [ "$#" -ge 2 ] || { echo "install.sh: missing value for --dir" >&2; exit 2; }
      BIN_DIR="$2"
      shift 2
      ;;
    --repo)
      [ "$#" -ge 2 ] || { echo "install.sh: missing value for --repo" >&2; exit 2; }
      REPO="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "install.sh: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

command -v curl >/dev/null 2>&1 || { echo "install.sh: curl is required" >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { echo "install.sh: tar is required" >&2; exit 1; }

UNAME_S=$(uname -s)
UNAME_M=$(uname -m)

case "$UNAME_S" in
  Linux) OS="linux" ;;
  Darwin) OS="darwin" ;;
  *)
    echo "install.sh: unsupported OS '$UNAME_S' (expected Linux or Darwin)" >&2
    exit 1
    ;;
esac

case "$UNAME_M" in
  x86_64 | amd64) ARCH="x64" ;;
  aarch64 | arm64) ARCH="arm64" ;;
  *)
    echo "install.sh: unsupported architecture '$UNAME_M' (expected x86_64 or arm64)" >&2
    exit 1
    ;;
esac

if [ "$OS" = "darwin" ] && [ "$ARCH" = "x64" ]; then
  echo "install.sh: prebuilt darwin-x64 tarballs are not published; build from source or run Docker" >&2
  exit 1
fi

if [ "$VERSION" = "latest" ]; then
  RESOLVED_URL=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest")
  VERSION="${RESOLVED_URL##*/}"
  if [ -z "$VERSION" ] || [ "$VERSION" = "latest" ]; then
    echo "install.sh: could not resolve latest release tag for ${REPO}" >&2
    exit 1
  fi
fi

if [ -z "$BIN_DIR" ]; then
  BIN_DIR="${PREFIX%/}/bin"
  SHARE_WEB="${PREFIX%/}/share/grace/web"
else
  case "$BIN_DIR" in
    */bin) SHARE_WEB="${BIN_DIR%/bin}/share/grace/web" ;;
    *) SHARE_WEB="${BIN_DIR%/}/web" ;;
  esac
fi

ASSET="grace-${VERSION}-${OS}-${ARCH}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"

TMP_DIR=$(mktemp -d)
cleanup() {
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT INT TERM

echo "Downloading ${ASSET} from ${REPO} (${VERSION})..."
curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"
curl -fsSL "${BASE_URL}/SHA256SUMS" -o "${TMP_DIR}/SHA256SUMS"

EXPECTED_SHA=$(awk -v target="$ASSET" '$2 == target || $2 == ("*" target) { print $1; exit }' "${TMP_DIR}/SHA256SUMS")
if [ -z "$EXPECTED_SHA" ]; then
  echo "install.sh: missing checksum entry for ${ASSET} in SHA256SUMS" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA=$(sha256sum "${TMP_DIR}/${ASSET}" | awk '{ print $1 }')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA=$(shasum -a 256 "${TMP_DIR}/${ASSET}" | awk '{ print $1 }')
else
  echo "install.sh: sha256sum or shasum is required to verify download" >&2
  exit 1
fi

if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "install.sh: checksum mismatch for ${ASSET}" >&2
  echo "  expected: ${EXPECTED_SHA}" >&2
  echo "  actual:   ${ACTUAL_SHA}" >&2
  exit 1
fi

mkdir -p "${TMP_DIR}/extract"
tar -xzf "${TMP_DIR}/${ASSET}" -C "${TMP_DIR}/extract"

if [ ! -f "${TMP_DIR}/extract/bin/grace" ]; then
  echo "install.sh: archive missing bin/grace" >&2
  exit 1
fi

mkdir -p "$BIN_DIR" "$(dirname -- "$SHARE_WEB")"
install -m 0755 "${TMP_DIR}/extract/bin/grace" "${BIN_DIR}/grace"

if [ -d "${TMP_DIR}/extract/share/grace/web" ]; then
  rm -rf -- "$SHARE_WEB"
  cp -R "${TMP_DIR}/extract/share/grace/web" "$SHARE_WEB"
fi

echo "Installed grace ${VERSION} to ${BIN_DIR}/grace"
if [ -d "$SHARE_WEB" ]; then
  echo "Installed PWA assets to ${SHARE_WEB}"
fi
case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    echo "Add ${BIN_DIR} to your PATH to invoke 'grace' directly:"
    echo "  export PATH=\"${BIN_DIR}:\$PATH\""
    ;;
esac
