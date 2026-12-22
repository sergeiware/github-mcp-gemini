#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${DATA_DIR:-$HOME/.github-mcp-gemini}"
ENV_FILE="$DATA_DIR/env"
APPROVAL_FILE="$DATA_DIR/approval.secret"

mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR"

if [ ! -f "$APPROVAL_FILE" ]; then
  node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("base64url") + "\n")' > "$APPROVAL_FILE"
  chmod 600 "$APPROVAL_FILE"
  echo "Generated approval secret at $APPROVAL_FILE (mode 600)."
fi

PUBLIC_URL="${PUBLIC_URL:-}"
if [ -z "$PUBLIC_URL" ]; then
  read -r -p "Public HTTPS MCP URL (e.g. https://mcp.example.com/mcp): " PUBLIC_URL
fi
if [ -z "$PUBLIC_URL" ]; then
  echo "error: PUBLIC_URL is required" >&2
  exit 1
fi

REPOS="${REPOS:-}"
if [ -z "$REPOS" ]; then
  read -r -p "Allowed repositories CSV (e.g. owner/repo1,owner/repo2 or *): " REPOS
fi
REPOS="${REPOS:-*}"

PROTECTED_BRANCHES="${PROTECTED_BRANCHES:-main,master}"
PORT="${PORT:-7814}"
HOST="${HOST:-127.0.0.1}"

AUTH_MODE="${AUTH_MODE:-}"
if [ -z "$AUTH_MODE" ]; then
  read -r -p "Auth mode [app/pat] (default: app): " AUTH_MODE
fi
AUTH_MODE="${AUTH_MODE:-app}"

{
  echo "PUBLIC_URL=$PUBLIC_URL"
  echo "HOST=$HOST"
  echo "PORT=$PORT"
  echo "DATA_DIR=$DATA_DIR"
  echo "APPROVAL_SECRET_FILE=$APPROVAL_FILE"
  echo "REPOS=$REPOS"
  echo "PROTECTED_BRANCHES=$PROTECTED_BRANCHES"
  if [ "$AUTH_MODE" = "app" ]; then
    GITHUB_APP_ID="${GITHUB_APP_ID:-}"
    GITHUB_APP_INSTALLATION_ID="${GITHUB_APP_INSTALLATION_ID:-}"
    GITHUB_APP_PRIVATE_KEY_FILE="${GITHUB_APP_PRIVATE_KEY_FILE:-$DATA_DIR/github-app.pem}"
    if [ -z "$GITHUB_APP_ID" ]; then
      read -r -p "GitHub App ID: " GITHUB_APP_ID
    fi
    if [ -z "$GITHUB_APP_INSTALLATION_ID" ]; then
      read -r -p "GitHub App Installation ID: " GITHUB_APP_INSTALLATION_ID
    fi
    echo "GITHUB_APP_ID=$GITHUB_APP_ID"
    echo "GITHUB_APP_INSTALLATION_ID=$GITHUB_APP_INSTALLATION_ID"
    echo "GITHUB_APP_PRIVATE_KEY_FILE=$GITHUB_APP_PRIVATE_KEY_FILE"
    echo "VERIFY_COMMITS=1"
  else
    GITHUB_TOKEN_FILE="${GITHUB_TOKEN_FILE:-$DATA_DIR/github.token}"
    echo "GITHUB_TOKEN_FILE=$GITHUB_TOKEN_FILE"
    echo "VERIFY_COMMITS=1"
  fi
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"

echo ""
echo "Wrote $ENV_FILE (mode 600)."
echo "Next steps:"
echo "  1. Ensure your private key or token file exists with mode 600."
echo "  2. Start the server:"
echo "       set -a && source \"$ENV_FILE\" && set +a && npm start"
echo "  3. In gemini.google.com -> Settings -> Personalize -> Connectors:"
echo "       Add custom app named 'GitHub' with URL: $PUBLIC_URL"
echo "       Approve OAuth using the secret in: $APPROVAL_FILE"
echo "  4. Open the 'GitHub' connector in Connectors and set every tool to Allow"
echo "     (or run: node scripts/gemini-allow-tools.mjs --connector GitHub)."
