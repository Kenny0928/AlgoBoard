#!/usr/bin/env bash
# macOS 簽章工具（自簽憑證）
#
# 為什麼需要：macOS 用 App 的簽章來記住「螢幕錄製」權限。
# 臨時簽章（ad-hoc）每次打包都不同，更新後權限就會失效；
# 改用固定的自簽憑證後，只要憑證不變，權限就會一直有效。
#
# 用法：
#   scripts/signing.sh init      第一次：產生憑證（存在 ~/.algoboard-signing/，請備份）
#   scripts/signing.sh build     用憑證簽章並打包（取代 npm run build）
#   scripts/signing.sh secrets   印出要放到 GitHub Secrets 的值（讓 CI 用同一張憑證）
set -euo pipefail

DIR="${ALGOBOARD_SIGNING_DIR:-$HOME/.algoboard-signing}"
NAME="AlgoBoard Self-Signed"
P12="$DIR/cert.p12"
PASSFILE="$DIR/p12-password"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

init() {
  if [[ -f "$P12" ]]; then echo "憑證已存在：$P12"; return; fi
  mkdir -p "$DIR"; chmod 700 "$DIR"
  local tmp; tmp="$(mktemp -d)"
  cat > "$tmp/cert.cnf" <<EOF
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=$NAME
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
EOF
  openssl rand -hex 16 > "$PASSFILE"; chmod 600 "$PASSFILE"
  openssl req -x509 -newkey rsa:2048 -nodes -days 7300 \
    -keyout "$tmp/key.pem" -out "$tmp/cert.pem" -config "$tmp/cert.cnf" 2>/dev/null
  openssl pkcs12 -export -legacy -inkey "$tmp/key.pem" -in "$tmp/cert.pem" \
    -out "$P12" -passout "file:$PASSFILE" 2>/dev/null \
  || openssl pkcs12 -export -inkey "$tmp/key.pem" -in "$tmp/cert.pem" \
    -out "$P12" -passout "file:$PASSFILE"
  chmod 600 "$P12"
  rm -rf "$tmp"
  echo "已產生憑證：$P12"
  echo "請備份 $DIR 整個資料夾；換了憑證，使用者就要重新授權一次。"
}

# 建立暫時的鑰匙圈、匯入憑證，印出憑證的 SHA-1（用來指定簽章身分）
# 參數：p12 檔、密碼
setup_keychain() {
  KC="$(mktemp -d)/algoboard.keychain-db"
  local kcpass; kcpass="$(openssl rand -hex 16)"
  security create-keychain -p "$kcpass" "$KC"
  security set-keychain-settings "$KC"
  security unlock-keychain -p "$kcpass" "$KC"
  security import "$1" -k "$KC" -P "$2" -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$kcpass" "$KC" >/dev/null
  ORIG_KEYCHAINS=$(security list-keychains -d user | tr -d '"' | xargs)
  # shellcheck disable=SC2086
  security list-keychains -d user -s "$KC" $ORIG_KEYCHAINS
  IDENTITY=$(security find-identity -p codesigning "$KC" | awk '/AlgoBoard Self-Signed/{print $2; exit}')
}
cleanup_keychain() {
  # shellcheck disable=SC2086
  [[ -n "${ORIG_KEYCHAINS:-}" ]] && security list-keychains -d user -s $ORIG_KEYCHAINS
  [[ -n "${KC:-}" ]] && security delete-keychain "$KC" 2>/dev/null || true
}

build() {
  [[ -f "$P12" ]] || init
  trap cleanup_keychain EXIT
  setup_keychain "$P12" "$(cat "$PASSFILE")"
  echo "簽章身分：$IDENTITY"
  cd "$ROOT"
  APPLE_SIGNING_IDENTITY="$IDENTITY" npx tauri build ${@+"$@"}
}

# CI 用：從 GitHub Secrets 還原憑證，把簽章身分寫進 GITHUB_ENV
ci() {
  if [[ -z "${MACOS_CERT_P12:-}" ]]; then
    echo "沒有設定 MACOS_CERT_P12，改用臨時簽章（使用者每次更新都要重新授權）"
    return
  fi
  local p12; p12="$(mktemp -d)/cert.p12"
  echo "$MACOS_CERT_P12" | base64 --decode > "$p12"
  setup_keychain "$p12" "$MACOS_CERT_PASSWORD"
  echo "APPLE_SIGNING_IDENTITY=$IDENTITY" >> "$GITHUB_ENV"
  echo "簽章身分：$IDENTITY"
}

secrets() {
  [[ -f "$P12" ]] || { echo "請先執行 scripts/signing.sh init"; exit 1; }
  echo "到 GitHub repo → Settings → Secrets and variables → Actions 新增："
  echo
  echo "MACOS_CERT_PASSWORD = $(cat "$PASSFILE")"
  echo
  echo "MACOS_CERT_P12 = （下面這一長串）"
  base64 < "$P12" | tr -d '\n'; echo
  echo
  echo "或用 gh 指令："
  echo "  gh secret set MACOS_CERT_PASSWORD < \"$PASSFILE\""
  echo "  base64 < \"$P12\" | tr -d '\\n' | gh secret set MACOS_CERT_P12"
}

case "${1:-}" in
  init) init ;;
  build) shift; build "$@" ;;
  ci) ci ;;
  secrets) secrets ;;
  *) echo "用法：$0 {init|build|ci|secrets}"; exit 1 ;;
esac
