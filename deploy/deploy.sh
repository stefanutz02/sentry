#!/usr/bin/env bash
# Deploys the current commit to the server, over one SSH connection.
#
#   bash deploy/deploy.sh root@your-server            # or user@host with passwordless sudo
#   SSH_PORT=2222 bash deploy/deploy.sh root@your-server
#
# The first run also uploads your local .env. Later runs keep the settings that
# are on the server; add --env to replace them.
set -euo pipefail
cd "$(dirname "$0")/.."

target="${1:?Usage: bash deploy/deploy.sh user@server [--env]}"
domain="${DOMAIN:-sentry.stefanvasilescu.com}"
replace_env=0; [[ "${2:-}" == "--env" ]] && replace_env=1
[[ "$domain" =~ ^[a-z0-9.-]+$ ]] || { echo "Bad DOMAIN: $domain" >&2; exit 1; }

[[ -z "$(git status --porcelain)" ]] || echo "Note: uncommitted changes are not deployed."
echo "Deploying $(git rev-parse --short HEAD) to https://$domain"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/bundle"
git archive HEAD | tar -x -C "$work/bundle"
[[ -f .env ]] && cp .env "$work/bundle/uploaded.env"

tar -C "$work/bundle" -czf - . | ssh -p "${SSH_PORT:-22}" "$target" "
  set -e
  umask 077
  dir=\$(mktemp -d)
  trap 'rm -rf \"\$dir\"' EXIT
  tar -xzf - -C \"\$dir\"
  if [ \$(id -u) = 0 ]; then run=''; else run='sudo -n'; fi
  \$run bash \"\$dir/deploy/server.sh\" '$domain' $replace_env
"
