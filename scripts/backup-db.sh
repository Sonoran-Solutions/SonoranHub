#!/usr/bin/env bash
# ==============================================================================
# Sonoran Hub — Production Database Backup Script
# ==============================================================================
# Creates an atomic pg_dump custom format backup with SHA256 checksum and
# automated retention pruning.
#
# Usage:
#   scripts/backup-db.sh [options]
#
# Options:
#   --database-url <url>      Direct database URL (uses local pg_dump)
#   --backup-dir <path>       Directory to store backups (default: ./backups)
#   --retention-days <days>   Days to keep backups (default: 14, keeps newest)
#   --compose-file <path>     Compose file path (default: docker-compose.prod.yml)
#   -h, --help                Show this help message
# ==============================================================================

set -euo pipefail

# Enforce secure umask so backup files are never world/group readable
umask 077

DATABASE_URL="${DATABASE_URL:-}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"

# Parse command line options
while [[ $# -gt 0 ]]; do
  case "$1" in
    --database-url)
      DATABASE_URL="$2"
      shift 2
      ;;
    --backup-dir)
      BACKUP_DIR="$2"
      shift 2
      ;;
    --retention-days)
      RETENTION_DAYS="$2"
      shift 2
      ;;
    --compose-file)
      COMPOSE_FILE="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--database-url <url>] [--backup-dir <path>] [--retention-days <days>] [--compose-file <path>]"
      exit 0
      ;;
    *)
      echo "Error: Unknown option $1" >&2
      exit 1
      ;;
  esac
done

mkdir -p "$BACKUP_DIR"

TIMESTAMP=$(date -u +"%Y%m%dT%H%M%SZ")
DUMP_FILE="${BACKUP_DIR}/sonoran_hub_${TIMESTAMP}.dump"
TMP_FILE="${DUMP_FILE}.tmp"

# Clean up temporary file on failure
cleanup_tmp() {
  if [[ -f "$TMP_FILE" ]]; then
    rm -f "$TMP_FILE"
  fi
}
trap cleanup_tmp EXIT INT TERM

if [[ -n "$DATABASE_URL" ]]; then
  echo "Backing up database via DATABASE_URL to $DUMP_FILE..."
  if ! command -v pg_dump >/dev/null 2>&1; then
    echo "Error: 'pg_dump' is required for --database-url mode but was not found in PATH." >&2
    exit 1
  fi
  pg_dump "$DATABASE_URL" --format=custom --no-owner --no-acl > "$TMP_FILE"
else
  echo "Backing up database via Docker Compose to $DUMP_FILE..."
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD=(docker-compose)
  else
    echo "Error: neither 'docker compose' nor 'docker-compose' found in PATH." >&2
    exit 1
  fi

  COMPOSE_ARGS=(-f "$COMPOSE_FILE")
  ENV_FILE=""
  if [[ -f ".env.prod" ]]; then
    ENV_FILE=".env.prod"
  elif [[ -f "$(dirname "$COMPOSE_FILE")/.env.prod" ]]; then
    ENV_FILE="$(dirname "$COMPOSE_FILE")/.env.prod"
  fi

  if [[ -n "$ENV_FILE" ]]; then
    COMPOSE_ARGS+=(--env-file "$ENV_FILE")
  fi

  POSTGRES_USER="${POSTGRES_USER:-sonoran_hub}"
  POSTGRES_DB="${POSTGRES_DB:-sonoran_hub}"
  if [[ -n "$ENV_FILE" ]]; then
    # Fall back cleanly to the default when .env.prod omits a value.
    val="$(grep -E '^POSTGRES_USER=' "$ENV_FILE" 2>/dev/null | head -n 1 | cut -d '=' -f2- | tr -d "\"'" || true)"
    POSTGRES_USER="${val:-$POSTGRES_USER}"
    val="$(grep -E '^POSTGRES_DB=' "$ENV_FILE" 2>/dev/null | head -n 1 | cut -d '=' -f2- | tr -d "\"'" || true)"
    POSTGRES_DB="${val:-$POSTGRES_DB}"
  fi

  "${COMPOSE_CMD[@]}" "${COMPOSE_ARGS[@]}" exec -T postgres \
    pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --no-owner --no-acl > "$TMP_FILE"
fi

# Atomically commit dump file
mv "$TMP_FILE" "$DUMP_FILE"
chmod 600 "$DUMP_FILE"

# Generate SHA256 checksum file
(cd "$BACKUP_DIR" && sha256sum "$(basename "$DUMP_FILE")" > "$(basename "$DUMP_FILE").sha256")
chmod 600 "${DUMP_FILE}.sha256"

# Success: disarm cleanup trap
trap - EXIT INT TERM

echo "Backup completed successfully:"
echo "  Dump file: $DUMP_FILE"
echo "  Checksum:  ${DUMP_FILE}.sha256"

# ------------------------------------------------------------------------------
# Retention Pruning
# ------------------------------------------------------------------------------
if [[ "$RETENTION_DAYS" -gt 0 ]]; then
  echo "Evaluating backup retention (window: $RETENTION_DAYS days)..."
  NEWEST_BACKUP=""
  if compgen -G "${BACKUP_DIR}/sonoran_hub_*.dump" > /dev/null; then
    NEWEST_BACKUP=$(ls -1t "${BACKUP_DIR}"/sonoran_hub_*.dump 2>/dev/null | head -n 1)
  fi

  if [[ -n "$NEWEST_BACKUP" ]]; then
    while IFS= read -r old_file; do
      [[ -z "$old_file" ]] && continue
      if [[ "$old_file" != "$NEWEST_BACKUP" ]]; then
        echo "Pruning expired backup: $old_file"
        rm -f "$old_file" "${old_file}.sha256"
      else
        echo "Preserving newest backup regardless of retention age: $old_file"
      fi
    done < <(find "$BACKUP_DIR" -maxdepth 1 -name "sonoran_hub_*.dump" -type f -mtime +"$RETENTION_DAYS" 2>/dev/null || true)
  fi
fi
