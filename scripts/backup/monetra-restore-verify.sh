#!/usr/bin/env bash
set -euo pipefail
umask 077

BACKUP_DIR=""
IDENTITY_FILE=""
TARGET_DB_URL=""
EXTRACT_DIR=""
EXTRACT_ONLY="false"
CONFIRM_NON_PROD="false"
WORK_DIR=""

cleanup() {
  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage:
  monetra-restore-verify.sh \
    --backup-dir <dir-with-.age-and-SHA256SUMS> \
    --identity <path-to-age-private-key> \
    --confirm-target-is-non-production \
    (--extract-only [--extract-dir <dir>] | --target-db-url <postgres-url>)

Safety guardrails:
  - Always verifies SHA256SUMS before decrypting.
  - Requires explicit --confirm-target-is-non-production flag.
  - Refuses to run pg_restore against SUPABASE_DB_URL from environment.
  - Requires interactive confirmation typing "RESTORE NON-PROD" before pg_restore.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --backup-dir)
      BACKUP_DIR="${2:-}"
      shift 2
      ;;
    --identity)
      IDENTITY_FILE="${2:-}"
      shift 2
      ;;
    --target-db-url)
      TARGET_DB_URL="${2:-}"
      shift 2
      ;;
    --extract-dir)
      EXTRACT_DIR="${2:-}"
      shift 2
      ;;
    --extract-only)
      EXTRACT_ONLY="true"
      shift
      ;;
    --confirm-target-is-non-production)
      CONFIRM_NON_PROD="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[restore-verify] Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -z "${BACKUP_DIR}" || -z "${IDENTITY_FILE}" ]]; then
  echo "[restore-verify] --backup-dir and --identity are required." >&2
  usage >&2
  exit 1
fi

if [[ "${CONFIRM_NON_PROD}" != "true" ]]; then
  echo "[restore-verify] Refusing to run without --confirm-target-is-non-production." >&2
  exit 1
fi

if [[ "${EXTRACT_ONLY}" == "true" && -n "${TARGET_DB_URL}" ]]; then
  echo "[restore-verify] Use either --extract-only or --target-db-url, not both." >&2
  exit 1
fi

if [[ "${EXTRACT_ONLY}" != "true" && -z "${TARGET_DB_URL}" ]]; then
  echo "[restore-verify] Specify either --extract-only or --target-db-url." >&2
  exit 1
fi

if [[ -n "${TARGET_DB_URL}" && -n "${SUPABASE_DB_URL:-}" && "${TARGET_DB_URL}" == "${SUPABASE_DB_URL}" ]]; then
  echo "[restore-verify] Refusing to restore into SUPABASE_DB_URL (looks like production DB)." >&2
  exit 1
fi

if [[ ! -d "${BACKUP_DIR}" ]]; then
  echo "[restore-verify] Backup directory not found: ${BACKUP_DIR}" >&2
  exit 1
fi
if [[ ! -f "${BACKUP_DIR}/SHA256SUMS" ]]; then
  echo "[restore-verify] SHA256SUMS missing in ${BACKUP_DIR}" >&2
  exit 1
fi
if [[ ! -f "${IDENTITY_FILE}" ]]; then
  echo "[restore-verify] age private key file not found: ${IDENTITY_FILE}" >&2
  exit 1
fi

for cmd in sha256sum age tar; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "[restore-verify] Required command not found: ${cmd}" >&2
    exit 1
  fi
done
if [[ -n "${TARGET_DB_URL}" ]] && ! command -v pg_restore >/dev/null 2>&1; then
  echo "[restore-verify] Required command not found: pg_restore" >&2
  exit 1
fi

# 1. Verify integrity checksums before decryption.
echo "[restore-verify] Verifying SHA256SUMS..."
(
  cd "${BACKUP_DIR}"
  sha256sum -c SHA256SUMS
)

DB_ENC="$(find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'monetra-db-*.dump.age' | sort | tail -n 1)"
STORAGE_ENC="$(find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'monetra-storage-*.tar.gz.age' | sort | tail -n 1)"

if [[ -z "${DB_ENC}" || -z "${STORAGE_ENC}" ]]; then
  echo "[restore-verify] Missing encrypted DB dump or storage archive in ${BACKUP_DIR}" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
chmod 700 "${WORK_DIR}"
DB_DUMP="${WORK_DIR}/monetra-db.dump"
STORAGE_TAR="${WORK_DIR}/monetra-storage.tar.gz"
STORAGE_OUT="${EXTRACT_DIR:-${WORK_DIR}/storage-extracted}"

# 2. Decrypt artifacts with offline private key.
echo "[restore-verify] Decrypting database dump..."
age --decrypt --identity "${IDENTITY_FILE}" --output "${DB_DUMP}" "${DB_ENC}"
if [[ ! -s "${DB_DUMP}" ]]; then
  echo "[restore-verify] Decrypted database dump is empty." >&2
  exit 1
fi

echo "[restore-verify] Decrypting storage archive..."
age --decrypt --identity "${IDENTITY_FILE}" --output "${STORAGE_TAR}" "${STORAGE_ENC}"
if [[ ! -s "${STORAGE_TAR}" ]]; then
  echo "[restore-verify] Decrypted storage archive is empty." >&2
  exit 1
fi

mkdir -p "${STORAGE_OUT}"
tar -xzf "${STORAGE_TAR}" -C "${STORAGE_OUT}"
FILE_COUNT="$(find "${STORAGE_OUT}" -type f | wc -l | tr -d ' ')"
echo "[restore-verify] Storage archive extracted cleanly (${FILE_COUNT} files)."

if [[ "${EXTRACT_ONLY}" == "true" ]]; then
  if command -v pg_restore >/dev/null 2>&1; then
    echo "[restore-verify] Verifying pg_restore archive table of contents..."
    TOC_COUNT="$(pg_restore --list "${DB_DUMP}" | wc -l | tr -d ' ')"
    echo "[restore-verify] DB dump TOC verified (${TOC_COUNT} entries)."
  fi
  echo "[restore-verify] Extract-only verification succeeded."
  exit 0
fi

# 3. Interactive safety prompt before touching the non-production target database.
echo ""
echo "WARNING: This will run pg_restore (--clean --if-exists) against the specified NON-PRODUCTION database."
read -r -p "Type exactly 'RESTORE NON-PROD' to continue: " USER_CONFIRM
if [[ "${USER_CONFIRM}" != "RESTORE NON-PROD" ]]; then
  echo "[restore-verify] Aborted by user." >&2
  exit 1
fi

echo "[restore-verify] Restoring database into non-production target..."
pg_restore \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges \
  --dbname="${TARGET_DB_URL}" \
  "${DB_DUMP}"

echo "[restore-verify] Non-production restore verification succeeded."
