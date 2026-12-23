#!/bin/bash
# Fetches the dev secrets from AWS Secrets Manager and rewrites each given repo's env file.
# Usage: fetch_env.sh <repo-dir...>
# This is the --env-only path of scripts/start_service.sh, run once for several repos.
# Secret values never go to argv or stdout: they pass to write_env_file.py through the environment.
set -uo pipefail

SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AWS_PROFILE_NAME="octonomy-dev"
AWS_REGION_NAME="eu-central-1"
SECRET_PREFIX="qs-dev-ec1-apps"           # local-development set: localhost URLs, local queues, settings
CENTRAL_SECRET_ID="oc-dev-ec1-central-env-secret-v1"  # what deployed dev uses: current tokens and keys
BACKUP_ROOT="$HOME/.octonomy/env-backups"

# Same secret naming as start_service.sh: quickstep reads the backend secret.
service_secret_id() {
  local service="$1"
  [ "$service" = "quickstep" ] && service="backend"
  echo "${SECRET_PREFIX}-${service}-secrets"
}

# The block of the central secret that holds a repo's own credentials.
central_block() {
  case "$1" in
    backend | quickstep) echo "api" ;;
    frontend) echo "app" ;;
    octonomy-platform-api) echo "platform-api" ;;
    *) echo "$1" ;;
  esac
}

fetch_secret() {
  aws secretsmanager get-secret-value --secret-id "$1" --profile "$AWS_PROFILE_NAME" \
    --region "$AWS_REGION_NAME" --query SecretString --output text 2>/dev/null
}

echo "Checking AWS credentials ($AWS_PROFILE_NAME)..."
if ! aws sts get-caller-identity --profile "$AWS_PROFILE_NAME" > /dev/null 2>&1; then
  echo "Session expired or missing. Starting SSO login..."
  aws sso login --profile "$AWS_PROFILE_NAME" || { echo "AWS SSO login failed"; exit 1; }
fi

SHARED_JSON=$(fetch_secret "${SECRET_PREFIX}-shared-secrets")
if [ -z "$SHARED_JSON" ]; then
  echo "Could not read ${SECRET_PREFIX}-shared-secrets"
  exit 1
fi
echo "✓ Shared secrets fetched"

# Stop here rather than write old tokens: repos on different tokens reject each other's calls.
CENTRAL_JSON=$(fetch_secret "$CENTRAL_SECRET_ID")
if [ -z "$CENTRAL_JSON" ]; then
  echo "Could not read ${CENTRAL_SECRET_ID}"
  exit 1
fi
echo "✓ Central credentials fetched"

status=0
for repo_dir in "$@"; do
  service=$(basename "$repo_dir")
  env_file="$repo_dir/.env"
  [ "$service" = "frontend" ] && env_file="$repo_dir/.env.local"

  secret_id=$(service_secret_id "$service")
  service_json=$(fetch_secret "$secret_id")
  echo ""
  echo "$service: ${secret_id} $([ -n "$service_json" ] && echo "fetched" || echo "not found, shared secrets only")"

  # Backups hold secrets, so they live outside the repo where `git add .` cannot pick them up.
  if [ -f "$env_file" ]; then
    backup_dir="$BACKUP_ROOT/$service"
    mkdir -p "$backup_dir" && chmod 700 "$BACKUP_ROOT" "$backup_dir"
    backup="$backup_dir/$(basename "$env_file").$(date +%Y%m%d%H%M%S)"
    cp -p "$env_file" "$backup" && chmod 600 "$backup"
    echo "  backup: $backup"
  fi

  SHARED_JSON_IN="$SHARED_JSON" SERVICE_JSON_IN="$service_json" CENTRAL_JSON_IN="$CENTRAL_JSON" \
    CENTRAL_BLOCK="$(central_block "$service")" ENV_FILE_OUT="$env_file" \
    DEFAULT_AWS_PROFILE="$AWS_PROFILE_NAME" python3 -I "$SCRIPTS_DIR/write_env_file.py" || status=1
done
echo ""
echo "Repos share service tokens: refresh every repo you run, then restart them."
exit $status
