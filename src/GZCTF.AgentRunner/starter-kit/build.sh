#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
mkdir -p "${DIST_DIR}"

if ! rustup target list --installed | grep -q "^wasm32-wasip1$"; then
  echo "[*] Installing Rust target wasm32-wasip1..."
  rustup target add wasm32-wasip1
fi

for dir in "${ROOT_DIR}/examples"/*; do
  [ -d "${dir}" ] || continue
  name="$(basename "${dir}")"
  echo "[*] Building ${name}..."
  (cd "${dir}" && cargo build --target wasm32-wasip1 --release)
  cp "${dir}/target/wasm32-wasip1/release/${name}.wasm" "${DIST_DIR}/${name}.wasm"
  echo "[+] Built: ${DIST_DIR}/${name}.wasm ($(du -h "${DIST_DIR}/${name}.wasm" | cut -f1))"
done

echo ""
echo "Done! Upload any .wasm file in ${DIST_DIR}/ to the GZCTF Agent page."
