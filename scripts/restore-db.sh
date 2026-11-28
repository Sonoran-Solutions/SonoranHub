#!/usr/bin/env bash
# ==============================================================================
# Sonoran Hub — Production Database Restore / Verify Script
# ==============================================================================
# Verifies and (optionally) restores a pg_dump custom-format backup produced by
# scripts/backup-db.sh.
#
# Safe by default:
#   * A sibling "<dump>.sha256" checksum is verified with `sha256sum -c` when
#     present, before anything else happens.
#   * --verify-only restores into a throwaway scratch database, prints row
#     counts for well-known tables, and ALWAYS drops the scratch database again
#     via an EXIT trap. The live database is never touched.
#   * Restoring over the live database requires the explicit --yes-overwrite
#     flag; without it the script refuses to run a live restore.
#
# Usage:
#   scripts/restore-db.sh --verify-only <dump-file> [options]
#   scripts/restore-db.sh --yes-overwrite <dump-file> [options]
#
# Options:
#   --verify-only <file>      Restore into a scratch DB and report row counts.
#   --yes-overwrite <file>    Restore into the live database (destructive).
#   --database-url <url>      Admin database URL (uses local psql + pg_restore).
#                             Without this, Docker Compose mode is used.
#   --compose-file <path>     Compose file path (default: docker-compose.prod.yml)
#   -h, --help                Show this help message
#
# The admin database URL must point at a maintenance database (e.g. "postgres")
# with permission to CREATE/DROP databases and to read the target database.
# ==============================================================================

set -euo pipefail

# Enforce secure umask so any scratch artifacts are never world/group readable.
umask 077

MODE=""
DUMP_FILE=""
DATABASE_URL="${DATABASE_URL:-}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
POSTGRES_USER="${POSTGRES_USER:-sonoran_hub}"
POSTGRES_DB="${POSTGRES_DB:-sonoran_hub}"
SCRATCH_DB=""
SCRATCH_CREATED=0

usage() {
  cat <<'EOF'
Usage:
  scripts/restore-db.sh --verify-only <dump-file> [options]
  scripts/restore-db.sh --yes-overwrite <dump-file> [options]

Options:
  --verify-only <file>   Restore into a scratch DB and report row counts (safe).
  --yes-overwrite <file> Restore into the live database (destructive, explicit).
  --database-url <url>   Admin DB URL; uses local psql + pg_restore.
  --compose-file <path>  Compose file path (default: docker-compose.prod.yml)
  -h, --help             Show this help message
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --verify-only)
      MODE="verify"
      DUMP_FILE="${2:-}"
      [[ -n "$DUMP_FILE" ]] || die "--verify-only requires a <dump-file>"
      shift 2
      ;;
    --yes-overwrite)
      MODE="restore"
      DUMP_FILE="${2:-}"
      [[ -n "$DUMP_FILE" ]] || die "--yes-overwrite requires a <dump-file>"
      shift 2
      ;;
    --database-url)
      DATABASE_URL="${2:-}"
      [[ -n "$DATABASE_URL" ]] || die "--database-url requires a value"
      shift 2
      ;;
    --compose-file)
      COMPOSE_FILE="${2:-}"
      [[ -n "$COMPOSE_FILE" ]] || die "--compose-file requires a value"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option $1 (use --help)"
      ;;
  esac
done

[[ -n "$MODE" ]] || die "one of --verify-only or --yes-overwrite is required (use --help)"
[[ -f "$DUMP_FILE" ]] || die "dump file not found: $DUMP_FILE"

# ------------------------------------------------------------------------------
# Checksum verification (sibling "<dump>.sha256" if present)
# ------------------------------------------------------------------------------
CHECKSUM_FILE="${DUMP_FILE}.sha256"
if [[ -f "$CHECKSUM_FILE" ]]; then
  if ! command -v sha256sum >/dev/null 2>&1; then
    die "sha256sum is required to verify $CHECKSUM_FILE but was not found in PATH"
  fi
  echo "Verifying checksum: $CHECKSUM_FILE"
  CHECKSUM_DIR="$(cd "$(dirname "$CHECKSUM_FILE")" && pwd)"
  CHECKSUM_BASE="$(basename "$CHECKSUM_FILE")"
  if ! (cd "$CHECKSUM_DIR" && sha256sum -c "$CHECKSUM_BASE" >/dev/null); then
    die "checksum verification FAILED for $DUMP_FILE (dump is corrupt or was modified)"
  fi
  echo "Checksum OK."
else
  echo "Warning: no checksum file found at $CHECKSUM_FILE; skipping verification." >&2
fi

# ------------------------------------------------------------------------------
# Execution backend
# ------------------------------------------------------------------------------
# In Compose mode, DB commands run inside the postgres container as the
# superuser (POSTGRES_USER), which can CREATE/DROP the scratch database and read
# the live one. The dump is streamed into the container over stdin.
using_docker=0
if [[ -z "$DATABASE_URL" ]]; then
  using_docker=1
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD=(docker-compose)
  else
    die "neither 'docker compose' nor 'docker-compose' found in PATH"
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
    # Fall back cleanly to defaults when .env.prod omits a value.
    val="$(grep -E '^POSTGRES_USER=' "$ENV_FILE" 2>/dev/null | head -n 1 | cut -d '=' -f2- | tr -d "\"'" || true)"
    POSTGRES_USER="${val:-$POSTGRES_USER}"
    val="$(grep -E '^POSTGRES_DB=' "$ENV_FILE" 2>/dev/null | head -n 1 | cut -d '=' -f2- | tr -d "\"'" || true)"
    POSTGRES_DB="${val:-$POSTGRES_DB}"
  fi

  # Run a psql command against the maintenance database inside the container.
  psql_admin() {
    "${COMPOSE_CMD[@]}" "${COMPOSE_ARGS[@]}" exec -T postgres \
      psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "${1:-postgres}" "${@:2}"
  }
  # Copy a dump file into the container at a given path (streamed over stdin).
  stage_dump_in_container() {
    local source_file="$1"
    local container_file="$2"
    "${COMPOSE_CMD[@]}" "${COMPOSE_ARGS[@]}" exec -T postgres \
      sh -c "cat > '$container_file'" < "$source_file"
  }
  # pg_restore a staged in-container dump file into a named database.
  pg_restore_db() {
    local target_db="$1"
    local container_file="$2"
    shift 2
    "${COMPOSE_CMD[@]}" "${COMPOSE_ARGS[@]}" exec -T postgres \
      pg_restore -U "$POSTGRES_USER" --no-owner --no-acl "$@" -d "$target_db" "$container_file"
  }
else
  command -v psql >/dev/null 2>&1 || die "'psql' is required for --database-url mode but was not found in PATH"
  command -v pg_restore >/dev/null 2>&1 || die "'pg_restore' is required for --database-url mode but was not found in PATH"

  psql_admin() {
    # First argument is ignored in URL mode (the admin URL is fixed); remaining
    # arguments are passed through to psql against the admin connection.
    shift || true
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 "$@"
  }
  # In URL mode the dump is local, so no staging is required.
  stage_dump_in_container() {
    : # no-op; the local file path is passed straight to pg_restore
  }
  # pg_restore a local dump file into the database named by its connection URL.
  pg_restore_db() {
    local target_url="$1"
    local source_file="$2"
    shift 2
    pg_restore --no-owner --no-acl "$@" -d "$target_url" "$source_file"
  }
fi

# ------------------------------------------------------------------------------
# Scratch database lifecycle (EXIT trap ALWAYS drops it)
# ------------------------------------------------------------------------------
cleanup() {
  local status=$?
  if [[ "$SCRATCH_CREATED" -eq 1 && -n "$SCRATCH_DB" ]]; then
    echo "Dropping scratch database ${SCRATCH_DB}..."
    if ! psql_admin postgres -c "DROP DATABASE IF EXISTS \"${SCRATCH_DB}\";" >/dev/null 2>&1; then
      echo "Warning: failed to drop scratch database ${SCRATCH_DB}; drop it manually." >&2
    fi
  fi
  # Best-effort removal of a temporary container-side dump copy.
  if [[ "$using_docker" -eq 1 && -n "${CONTAINER_DUMP_PATH:-}" ]]; then
    "${COMPOSE_CMD[@]}" "${COMPOSE_ARGS[@]}" exec -T postgres \
      rm -f "$CONTAINER_DUMP_PATH" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT

# Run a read-only query against a target database by name, mode-aware.
psql_target() {
  local target_db="$1"
  shift
  if [[ "$using_docker" -eq 1 ]]; then
    psql_admin "$target_db" "$@"
  else
    psql "$(db_connection_string "$target_db")" -v ON_ERROR_STOP=1 "$@"
  fi
}

# Row-count report shared by both modes. Older dumps may lack some tables, so
# every lookup is guarded by to_regclass(...) and never fails the run.
report_table_counts() {
  local target_db="$1"
  local line table
  line="$(psql_target "$target_db" -tA -c \
    "SELECT CASE WHEN to_regclass('public.schema_migrations') IS NULL THEN 'schema_migrations=<absent>' ELSE 'schema_migrations=' || (SELECT count(*) FROM schema_migrations) END;" 2>/dev/null || true)"
  echo "${line:-schema_migrations=<absent>}"
  for table in projects tickets machines owner_accounts; do
    line="$(psql_target "$target_db" -tA -c \
      "SELECT CASE WHEN to_regclass('public.${table}') IS NULL THEN '${table}=<absent>' ELSE '${table}=' || (SELECT count(*) FROM ${table}) END;" 2>/dev/null || true)"
    echo "${line:-${table}=<absent>}"
  done
}

# Build a connection string for a target DB name. Compose mode uses a
# container-local URL; URL mode reuses the admin URL's host/credentials but
# swaps the database name.
db_connection_string() {
  local target_db="$1"
  if [[ "$using_docker" -eq 1 ]]; then
    echo "postgresql://${POSTGRES_USER}@postgres:5432/${target_db}"
  else
    local base="${DATABASE_URL%%\?*}"
    local suffix=""
    [[ "$DATABASE_URL" == *"?"* ]] && suffix="?${DATABASE_URL#*\?}"
    echo "${base%/*}/${target_db}${suffix}"
  fi
}

# ------------------------------------------------------------------------------
# VERIFY-ONLY
# ------------------------------------------------------------------------------
if [[ "$MODE" == "verify" ]]; then
  SCRATCH_DB="sonoran_hub_restore_verify_$$"
  echo "Verifying $DUMP_FILE in scratch database ${SCRATCH_DB}..."

  # Create the scratch DB (also marks it for teardown in the EXIT trap).
  psql_admin postgres -c "CREATE DATABASE \"${SCRATCH_DB}\";" >/dev/null
  SCRATCH_CREATED=1

  if [[ "$using_docker" -eq 1 ]]; then
    # Copy the dump into the container so pg_restore reads it by path; the trap
    # removes this file afterwards.
    CONTAINER_DUMP_PATH="/tmp/${SCRATCH_DB}.dump"
    stage_dump_in_container "$DUMP_FILE" "$CONTAINER_DUMP_PATH"
    pg_restore_db "$SCRATCH_DB" "$CONTAINER_DUMP_PATH"
  else
    SCRATCH_URL="$(db_connection_string "$SCRATCH_DB")"
    pg_restore_db "$SCRATCH_URL" "$DUMP_FILE"
  fi

  echo "Restore into scratch database succeeded. Row counts:"
  report_table_counts "$SCRATCH_DB"
  echo "Verification complete; scratch database will now be dropped."
  exit 0
fi

# ------------------------------------------------------------------------------
# LIVE RESTORE (requires --yes-overwrite)
# ------------------------------------------------------------------------------
echo "!! LIVE RESTORE into database '${POSTGRES_DB}' from ${DUMP_FILE}" >&2
echo "!! This overwrites existing data. Continuing because --yes-overwrite was given." >&2

# --clean drops owned objects before recreating; --if-exists avoids noisy
# errors when restoring into a fresh database.
if [[ "$using_docker" -eq 1 ]]; then
  CONTAINER_DUMP_PATH="/tmp/sonoran_hub_live_restore_$$.dump"
  stage_dump_in_container "$DUMP_FILE" "$CONTAINER_DUMP_PATH"
  pg_restore_db "$POSTGRES_DB" "$CONTAINER_DUMP_PATH" --clean --if-exists
else
  LIVE_URL="$(db_connection_string "$POSTGRES_DB")"
  pg_restore_db "$LIVE_URL" "$DUMP_FILE" --clean --if-exists
fi

echo "Live restore complete. Row counts:"
report_table_counts "$POSTGRES_DB"
