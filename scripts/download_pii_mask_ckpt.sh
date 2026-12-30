#!/usr/bin/env bash
# Download and hash-verify the published PII mask checkpoint.
# The frozen encoder (hfl/chinese-roberta-wwm-ext, ~400 MB) is NOT in this
# asset; Hugging Face Hub supplies it the first time jevlike_serve.py starts.
#
# Canonical release:
#   Tag:    jevlike-pii-mask-v12.2
#   Asset:  jevlike_hf_pii_mask_v5_conv_crf.pt
#   SHA256: 82a2f4154ee9576d846914358cb9e380c256e65ab3254dea7369bc5ace735fba
#   Asset:  jevlike_pii_name_guard_v122.onnx
#   SHA256: 063865f3a4dc01ff8d4778f08e167da0dab3f98e9958ee93bc1fc01aa84c801d
#
# Previous fallback release:
#   jevlike-pii-mask-v4-bio (jevlike_hf_pii_mask_v4_concat_perclass.pt,
#     SHA256 0b4a63642b81ee3421d9d67f029c84554c43fb8467c31fbc80612e85041efb38)
#
# Usage:
#   scripts/download_pii_mask_ckpt.sh
#
# Writes models/jevlike_hf_pii_mask.pt by default. If JEVLIKE_MASK_CKPT is set,
# a relative value is resolved from the repo root. Set JEVLIKE_CKPT_FORCE=1 to
# replace an existing file.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="${JEVLIKE_RELEASE_REPO:-KLHA829/scam-detection-jev}"
TAG="jevlike-pii-mask-v12.2"
ASSET="jevlike_hf_pii_mask_v5_conv_crf.pt"
EXPECTED_SHA256="82a2f4154ee9576d846914358cb9e380c256e65ab3254dea7369bc5ace735fba"
DEST="${JEVLIKE_MASK_CKPT:-$ROOT/models/jevlike_hf_pii_mask.pt}"
case "$DEST" in
  /*) ;;
  *) DEST="$ROOT/$DEST" ;;
esac
DIR="$(dirname "$DEST")"
TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
# Windows ships `python`, not `python3` (a Windows venv has only python.exe), so the
# API fallback cannot assume the POSIX name.
PY="$(command -v python3 || command -v python || true)"
DOWNLOAD_URL="${JEVLIKE_DOWNLOAD_URL:-https://github.com/${REPO}/releases/download/${TAG}/${ASSET}}"
MIN_BYTES="${JEVLIKE_CKPT_MIN_BYTES:-2000000}"

mkdir -p "$DIR"
TMP="$DIR/.${ASSET}.partial"
SRC="$DIR/$ASSET"

looks_like_checkpoint() {
  local path="$1"
  [[ -f "$path" ]] || return 1
  local size
  size="$(wc -c < "$path" | tr -d ' ')"
  if [[ "$size" -lt "$MIN_BYTES" ]]; then
    echo "[WARN] $path is ${size} bytes (want >= ${MIN_BYTES}; likely an HTML login page)" >&2
    return 1
  fi
  if head -c 256 "$path" | grep -qiE '<html|<!doctype'; then
    echo "[WARN] $path looks like HTML, not a .pt checkpoint" >&2
    return 1
  fi
  return 0
}

sha256_of_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    if [[ -z "$PY" ]]; then
      echo "[ERROR] cannot verify SHA-256: no sha256sum, shasum, or python on PATH" >&2
      return 1
    fi
    "$PY" -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$file"
  fi
}

download_direct() {
  echo "[INFO] trying $DOWNLOAD_URL"
  local hdr=(-sSL --fail --location --output "$TMP")
  if [[ -n "$TOKEN" ]]; then
    hdr+=(-H "Authorization: Bearer ${TOKEN}")
    hdr+=(-H "Accept: application/octet-stream")
  fi
  if curl "${hdr[@]}" "$DOWNLOAD_URL" 2>/dev/null; then
    mv -f "$TMP" "$SRC"
    return 0
  fi
  rm -f "$TMP"
  return 1
}

download_with_gh() {
  echo "[INFO] gh release download $TAG ($ASSET) from $REPO"
  # Run from $DIR with a relative --dir. gh is a native binary on Windows and does
  # not translate MSYS paths: given /c/Users/... it writes to C:\c\Users\... instead
  # — silently, exit 0 — so the checkpoint lands outside the repo and the caller's
  # existence check fails. A relative --dir sidesteps path translation entirely.
  (
    cd "$DIR" || exit 1
    gh release download "$TAG" \
      --repo "$REPO" \
      --pattern "$ASSET" \
      --dir . \
      --clobber
  )
}

download_with_api() {
  local api="https://api.github.com/repos/${REPO}/releases/tags/${TAG}"
  echo "[INFO] GitHub API $api → asset $ASSET"
  local hdr=(-sS -H "Accept: application/vnd.github+json")
  if [[ -n "$TOKEN" ]]; then
    hdr+=(-H "Authorization: Bearer ${TOKEN}")
  fi
  local asset_url
  if [[ -z "$PY" ]]; then
    echo "[ERROR] no python3/python on PATH; cannot parse the release API response" >&2
    return 1
  fi
  asset_url="$(
    curl "${hdr[@]}" "$api" | "$PY" -c "
import json, sys
data = json.load(sys.stdin)
want = '''${ASSET}'''
for row in data.get('assets') or []:
    if row.get('name') == want:
        print(row.get('url') or '')
        sys.exit(0)
raise SystemExit('asset not found: ' + want)
"
  )"
  if [[ -z "$asset_url" ]]; then
    echo "[ERROR] could not resolve asset API URL for $ASSET in $TAG" >&2
    return 1
  fi
  local dl=(-sSL --fail -H "Accept: application/octet-stream")
  if [[ -n "$TOKEN" ]]; then
    dl+=(-H "Authorization: Bearer ${TOKEN}")
  fi
  curl "${dl[@]}" "$asset_url" -o "$TMP"
  mv -f "$TMP" "$SRC"
}

if [[ "${JEVLIKE_CKPT_FORCE:-0}" != "1" ]] && looks_like_checkpoint "$DEST"; then
  echo "[OK] already have $DEST ($(ls -lh "$DEST" | awk '{print $5}'))"
else
  ok=0
  if download_direct && looks_like_checkpoint "$SRC"; then
    ok=1
  else
    echo "[INFO] browser URL needs a logged-in session on a private repo; falling back to gh / API"
    rm -f "$TMP"
    if command -v gh >/dev/null 2>&1 && download_with_gh && looks_like_checkpoint "$SRC"; then
      ok=1
    elif download_with_api && looks_like_checkpoint "$SRC"; then
      ok=1
    fi
  fi

  if [[ "$ok" -ne 1 ]]; then
    echo "[ERROR] failed to download $ASSET from $DOWNLOAD_URL" >&2
    echo "[ERROR] Release page: https://github.com/${REPO}/releases/tag/${TAG}" >&2
    echo "[ERROR] For a private repo, run: gh auth login   (or set GH_TOKEN)" >&2
    exit 1
  fi

  if [[ "$(cd "$(dirname "$SRC")" && pwd)/$(basename "$SRC")" != "$(cd "$(dirname "$DEST")" && pwd)/$(basename "$DEST")" ]]; then
    cp -f "$SRC" "$DEST"
    echo "[OK] copied $SRC -> $DEST"
  else
    echo "[OK] checkpoint at $DEST"
  fi
fi

actual="$(sha256_of_file "$DEST")"
if [[ "$actual" != "$EXPECTED_SHA256" ]]; then
  echo "[ERROR] SHA-256 mismatch for $DEST" >&2
  echo "[ERROR] got:      $actual" >&2
  echo "[ERROR] expected: $EXPECTED_SHA256" >&2
  echo "[ERROR] remove the file or rerun with JEVLIKE_CKPT_FORCE=1 after checking why it differs" >&2
  exit 1
fi

echo "[OK] sha256 verified for PII mask checkpoint: $EXPECTED_SHA256"
echo "[INFO] Set JEVLIKE_MASK_CKPT=$DEST (or keep the default models/ path)."

# Companion V12.2 bilingual context-only ONNX name guard (reuses the same frozen encoder).
NAME_GUARD_MODE="${JEVLIKE_NAME_GUARD_ENABLED:-auto}"
case "$(printf '%s' "$NAME_GUARD_MODE" | tr '[:upper:]' '[:lower:]')" in
  0|false|no|off)
    echo "[INFO] JEVLIKE_NAME_GUARD_ENABLED=${NAME_GUARD_MODE}; skipping V12.2 name guard ONNX download."
    ;;
  *)
    NG_TAG="jevlike-pii-mask-v12.2"
    NG_ASSET="jevlike_pii_name_guard_v122.onnx"
    NG_SHA256="063865f3a4dc01ff8d4778f08e167da0dab3f98e9958ee93bc1fc01aa84c801d"
    NG_DEST="${JEVLIKE_NAME_GUARD_ONNX:-$ROOT/models/${NG_ASSET}}"
    case "$NG_DEST" in
      /*) ;;
      *) NG_DEST="$ROOT/$NG_DEST" ;;
    esac
    NG_DIR="$(dirname "$NG_DEST")"
    mkdir -p "$NG_DIR"
    NG_TMP="$NG_DIR/.${NG_ASSET}.partial"
    NG_SRC="$NG_DIR/$NG_ASSET"
    NG_URL="https://github.com/${REPO}/releases/download/${NG_TAG}/${NG_ASSET}"
    NG_MIN_BYTES=500000

    looks_like_name_guard() {
      local path="$1"
      [[ -f "$path" ]] || return 1
      local size
      size="$(wc -c < "$path" | tr -d ' ')"
      if [[ "$size" -lt "$NG_MIN_BYTES" ]]; then
        echo "[WARN] $path is ${size} bytes (want >= ${NG_MIN_BYTES})" >&2
        return 1
      fi
      if head -c 256 "$path" | grep -qiE '<html|<!doctype'; then
        echo "[WARN] $path looks like HTML, not an ONNX model" >&2
        return 1
      fi
      return 0
    }

    if [[ "${JEVLIKE_CKPT_FORCE:-0}" != "1" ]] && looks_like_name_guard "$NG_DEST"; then
      echo "[OK] already have $NG_DEST ($(ls -lh "$NG_DEST" | awk '{print $5}'))"
    else
      ng_ok=0
      hdr=(-sSL --fail --location --output "$NG_TMP")
      if [[ -n "$TOKEN" ]]; then
        hdr+=(-H "Authorization: Bearer ${TOKEN}")
        hdr+=(-H "Accept: application/octet-stream")
      fi
      if curl "${hdr[@]}" "$NG_URL" 2>/dev/null && mv -f "$NG_TMP" "$NG_SRC" && looks_like_name_guard "$NG_SRC"; then
        ng_ok=1
      else
        rm -f "$NG_TMP"
        if command -v gh >/dev/null 2>&1 && (cd "$NG_DIR" && gh release download "$NG_TAG" --repo "$REPO" --pattern "$NG_ASSET" --dir . --clobber) && looks_like_name_guard "$NG_SRC"; then
          ng_ok=1
        else
          ng_api="https://api.github.com/repos/${REPO}/releases/tags/${NG_TAG}"
          if [[ -n "$PY" ]]; then
            ng_hdr=(-sS -H "Accept: application/vnd.github+json")
            [[ -n "$TOKEN" ]] && ng_hdr+=(-H "Authorization: Bearer ${TOKEN}")
            ng_asset_url="$(curl "${ng_hdr[@]}" "$ng_api" | "$PY" -c "
import json, sys
data = json.load(sys.stdin)
for row in data.get('assets') or []:
    if row.get('name') == '''${NG_ASSET}''':
        print(row.get('url') or '')
        sys.exit(0)
" 2>/dev/null || true)"
            if [[ -n "$ng_asset_url" ]]; then
              ng_dl=(-sSL --fail -H "Accept: application/octet-stream")
              [[ -n "$TOKEN" ]] && ng_dl+=(-H "Authorization: Bearer ${TOKEN}")
              if curl "${ng_dl[@]}" "$ng_asset_url" -o "$NG_TMP" && mv -f "$NG_TMP" "$NG_SRC" && looks_like_name_guard "$NG_SRC"; then
                ng_ok=1
              fi
            fi
          fi
        fi
      fi
      if [[ "$ng_ok" -ne 1 ]]; then
        echo "[ERROR] failed to download $NG_ASSET from $NG_URL" >&2
        echo "[ERROR] Release page: https://github.com/${REPO}/releases/tag/${NG_TAG}" >&2
        exit 1
      fi
      if [[ "$(cd "$(dirname "$NG_SRC")" && pwd)/$(basename "$NG_SRC")" != "$(cd "$(dirname "$NG_DEST")" && pwd)/$(basename "$NG_DEST")" ]]; then
        cp -f "$NG_SRC" "$NG_DEST"
        echo "[OK] copied $NG_SRC -> $NG_DEST"
      else
        echo "[OK] V12.2 name guard ONNX at $NG_DEST"
      fi
    fi

    ng_actual="$(sha256_of_file "$NG_DEST")"
    if [[ "$ng_actual" != "$NG_SHA256" ]]; then
      echo "[ERROR] SHA-256 mismatch for $NG_DEST" >&2
      echo "[ERROR] got:      $ng_actual" >&2
      echo "[ERROR] expected: $NG_SHA256" >&2
      exit 1
    fi
    echo "[OK] sha256 verified for V12.2 name guard ONNX: $NG_SHA256"
    ;;
esac

echo "[INFO] First worker start still downloads ${JEVLIKE_ENCODER:-hfl/chinese-roberta-wwm-ext} from Hugging Face (~400 MB)."
