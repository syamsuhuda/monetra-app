#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${MONETRA_BACKUP_ENV:-/root/.config/monetra-backup/backup.env}"
CURRENT_STAGE="init"
WORK_DIR=""

send_failure_alert() {
  local stage="$1"
  local ts
  ts="$(TZ=Asia/Jakarta date '+%Y-%m-%d %H:%M WIB')"
  if [[ -n "${BACKUP_ALERT_TELEGRAM_BOT_TOKEN:-}" && -n "${BACKUP_ALERT_TELEGRAM_CHAT_ID:-}" ]]; then
    local msg
    msg="[BACKUP GAGAL] Monetra VPS backup berhenti pada tahap: ${stage} (${ts}). Cek log cron VPS."
    curl -sS --max-time 10 -o /dev/null \
      -X POST "https://api.telegram.org/bot${BACKUP_ALERT_TELEGRAM_BOT_TOKEN}/sendMessage" \
      --data-urlencode "chat_id=${BACKUP_ALERT_TELEGRAM_CHAT_ID}" \
      --data-urlencode "text=${msg}" || true
  fi
}

cleanup() {
  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
  fi
}

on_error() {
  local exit_code=$?
  echo "[monetra-backup] FAILED at stage=${CURRENT_STAGE} (exit=${exit_code})" >&2
  send_failure_alert "${CURRENT_STAGE}"
  exit "${exit_code}"
}

trap cleanup EXIT
trap on_error ERR

require_var() {
  local var_name="$1"
  local val="${!var_name:-}"
  if [[ -z "${val}" ]]; then
    echo "[monetra-backup] Missing required variable: ${var_name}" >&2
    exit 1
  fi
}

require_cmd() {
  local cmd="$1"
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "[monetra-backup] Required command not found: ${cmd}" >&2
    exit 1
  fi
}

# Validate env file existence and strict permissions (600 or 400).
CURRENT_STAGE="load_env"
if [[ ! -f "${ENV_FILE}" ]]; then
  echo "[monetra-backup] Env file not found: ${ENV_FILE}" >&2
  exit 1
fi
ENV_PERM="$(stat -c '%a' "${ENV_FILE}")"
if [[ "${ENV_PERM}" != "600" && "${ENV_PERM}" != "400" ]]; then
  echo "[monetra-backup] Refusing to read ${ENV_FILE} with unsafe permissions (${ENV_PERM}). Run: chmod 600 ${ENV_FILE}" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "${ENV_FILE}"
set +a

require_var SUPABASE_DB_URL
require_var SUPABASE_URL
require_var SUPABASE_SERVICE_ROLE_KEY
require_var AGE_PUBLIC_KEY
require_var RCLONE_REMOTE

if [[ "${AGE_PUBLIC_KEY}" != age1* ]]; then
  echo "[monetra-backup] AGE_PUBLIC_KEY must be a public key starting with 'age1' (never store private keys on VPS)." >&2
  exit 1
fi

STORAGE_BUCKET="${STORAGE_BUCKET:-chat-images}"
STORAGE_MIRROR_DIR="${STORAGE_MIRROR_DIR:-/var/lib/monetra-backup/storage-mirror}"
STORAGE_MANIFEST_PATH="${STORAGE_MANIFEST_PATH:-/var/lib/monetra-backup/storage-manifest.json}"
LOCK_FILE="${LOCK_FILE:-/tmp/monetra-backup.lock}"
DAILY_RETENTION_DAYS="${DAILY_RETENTION_DAYS:-14}"
WEEKLY_RETENTION_DAYS="${WEEKLY_RETENTION_DAYS:-28}"
RCLONE_EXTRA_ARGS=()
if [[ -n "${RCLONE_CONFIG:-}" ]]; then
  RCLONE_EXTRA_ARGS=(--config "${RCLONE_CONFIG}")
fi

for cmd in flock pg_dump node tar age sha256sum rclone curl date; do
  require_cmd "${cmd}"
done

# Prevent overlapping cron runs.
CURRENT_STAGE="acquire_lock"
exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  echo "[monetra-backup] Another backup instance is already running; skipping."
  exit 0
fi

BACKUP_DATE="$(TZ=Asia/Jakarta date '+%Y-%m-%d')"
DAY_OF_WEEK="$(TZ=Asia/Jakarta date '+%u')" # 7 = Sunday
STAMP="$(TZ=Asia/Jakarta date '+%Y%m%d-%H%M')"

WORK_DIR="$(mktemp -d)"
chmod 700 "${WORK_DIR}"
OUT_DIR="${WORK_DIR}/out"
mkdir -p "${OUT_DIR}"

DB_DUMP="${WORK_DIR}/monetra-db-${STAMP}.dump"
STORAGE_TAR="${WORK_DIR}/monetra-storage-${STAMP}.tar.gz"
DB_ENC="${OUT_DIR}/monetra-db-${BACKUP_DATE}.dump.age"
STORAGE_ENC="${OUT_DIR}/monetra-storage-${BACKUP_DATE}.tar.gz.age"
CHECKSUMS_FILE="${OUT_DIR}/SHA256SUMS"

# 1. PostgreSQL custom-format dump (schema + data including auth/security tables).
CURRENT_STAGE="pg_dump"
echo "[monetra-backup] Dumping PostgreSQL database..."
pg_dump "${SUPABASE_DB_URL}" \
  --format=custom \
  --no-owner \
  --no-privileges \
  --file="${DB_DUMP}"

if [[ ! -s "${DB_DUMP}" ]]; then
  echo "[monetra-backup] Database dump is empty." >&2
  exit 1
fi

# 2. Incremental Supabase Storage mirror + gzip archive.
CURRENT_STAGE="sync_storage"
echo "[monetra-backup] Syncing storage bucket (${STORAGE_BUCKET})..."
mkdir -p "${STORAGE_MIRROR_DIR}" "$(dirname "${STORAGE_MANIFEST_PATH}")"
SUPABASE_URL="${SUPABASE_URL}" \
SUPABASE_SERVICE_ROLE_KEY="${SUPABASE_SERVICE_ROLE_KEY}" \
STORAGE_BUCKET="${STORAGE_BUCKET}" \
STORAGE_MIRROR_DIR="${STORAGE_MIRROR_DIR}" \
STORAGE_MANIFEST_PATH="${STORAGE_MANIFEST_PATH}" \
  node "${SCRIPT_DIR}/sync-storage.mjs"

CURRENT_STAGE="archive_storage"
tar -czf "${STORAGE_TAR}" -C "${STORAGE_MIRROR_DIR}" .
if [[ ! -s "${STORAGE_TAR}" ]]; then
  echo "[monetra-backup] Storage archive is empty." >&2
  exit 1
fi

# 3. Asymmetric age encryption + SHA-256 manifest, then wipe plaintext immediately.
CURRENT_STAGE="encrypt"
echo "[monetra-backup] Encrypting artifacts with age public key..."
age -r "${AGE_PUBLIC_KEY}" -o "${DB_ENC}" "${DB_DUMP}"
age -r "${AGE_PUBLIC_KEY}" -o "${STORAGE_ENC}" "${STORAGE_TAR}"

if [[ ! -s "${DB_ENC}" || ! -s "${STORAGE_ENC}" ]]; then
  echo "[monetra-backup] Encrypted backup artifact is empty." >&2
  exit 1
fi
rm -f "${DB_DUMP}" "${STORAGE_TAR}"

(
  cd "${OUT_DIR}"
  sha256sum "$(basename "${DB_ENC}")" "$(basename "${STORAGE_ENC}")" > "${CHECKSUMS_FILE}"
)

verify_remote_backup() {
  local remote_path="$1"
  local expected_name expected_size actual_size
  local listing
  listing="$(rclone "${RCLONE_EXTRA_ARGS[@]}" lsjson --files-only "${remote_path}")"

  for f in "${DB_ENC}" "${STORAGE_ENC}" "${CHECKSUMS_FILE}"; do
    expected_name="$(basename "${f}")"
    expected_size="$(stat -c '%s' "${f}")"
    actual_size="$(node -e '
      const list = JSON.parse(process.argv[1]);
      const name = process.argv[2];
      const match = list.find((item) => item && item.Name === name);
      console.log(match && Number.isFinite(match.Size) ? match.Size : -1);
    ' "${listing}" "${expected_name}")"

    if [[ "${actual_size}" != "${expected_size}" || "${actual_size}" -le 0 ]]; then
      echo "[monetra-backup] Remote verification failed for ${remote_path}/${expected_name} (expected=${expected_size}, actual=${actual_size})" >&2
      return 1
    fi
  done
}

prune_dated_folders() {
  local parent_remote="$1"
  local keep_days="$2"
  local cutoff_date
  cutoff_date="$(TZ=Asia/Jakarta date -d "${keep_days} days ago" '+%Y-%m-%d')"

  while IFS= read -r folder_name; do
    folder_name="${folder_name%/}"
    if [[ ! "${folder_name}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
      continue
    fi
    if [[ "${folder_name}" < "${cutoff_date}" ]]; then
      echo "[monetra-backup] Pruning expired backup folder: ${parent_remote}/${folder_name}"
      rclone "${RCLONE_EXTRA_ARGS[@]}" purge "${parent_remote}/${folder_name}"
    fi
  done < <(rclone "${RCLONE_EXTRA_ARGS[@]}" lsf --dirs-only "${parent_remote}" || true)
}

# 4. Upload to Google Drive via rclone and verify sizes before pruning.
CURRENT_STAGE="upload_daily"
DAILY_REMOTE="${RCLONE_REMOTE%/}/daily/${BACKUP_DATE}"
echo "[monetra-backup] Uploading daily backup to ${DAILY_REMOTE}..."
rclone "${RCLONE_EXTRA_ARGS[@]}" copy "${OUT_DIR}" "${DAILY_REMOTE}"
verify_remote_backup "${DAILY_REMOTE}"

if [[ "${DAY_OF_WEEK}" == "7" ]]; then
  CURRENT_STAGE="upload_weekly"
  WEEKLY_REMOTE="${RCLONE_REMOTE%/}/weekly/${BACKUP_DATE}"
  echo "[monetra-backup] Uploading weekly backup to ${WEEKLY_REMOTE}..."
  rclone "${RCLONE_EXTRA_ARGS[@]}" copy "${OUT_DIR}" "${WEEKLY_REMOTE}"
  verify_remote_backup "${WEEKLY_REMOTE}"
fi

CURRENT_STAGE="retention_prune"
prune_dated_folders "${RCLONE_REMOTE%/}/daily" "${DAILY_RETENTION_DAYS}"
prune_dated_folders "${RCLONE_REMOTE%/}/weekly" "${WEEKLY_RETENTION_DAYS}"

# 5. Non-blocking external dead-man's switch heartbeat ping (https:// only).
CURRENT_STAGE="heartbeat"
if [[ -n "${BACKUP_HEARTBEAT_URL:-}" ]]; then
  if [[ "${BACKUP_HEARTBEAT_URL}" == https://* ]]; then
    curl -fsS --max-time 5 --output /dev/null "${BACKUP_HEARTBEAT_URL}" || \
      echo "[monetra-backup] Warning: heartbeat ping failed (backup itself succeeded)." >&2
  else
    echo "[monetra-backup] Warning: skipping non-https BACKUP_HEARTBEAT_URL." >&2
  fi
fi

echo "[monetra-backup] Completed successfully for ${BACKUP_DATE}."
