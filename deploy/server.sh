#!/usr/bin/env bash
# Runs on the server, as root. Called by deploy.sh; safe to run again and again.
# Installs Sentry next to whatever else is there: its own user, its own copy of
# Node, its own nginx site. Other sites are not touched.
set -euo pipefail

DOMAIN="$1"
REPLACE_ENV="${2:-0}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
NODE_VERSION=v22.22.3
APP=/opt/sentry
ENV_FILE=/etc/sentry/sentry.env
SITE=/etc/nginx/sites-available/sentry.conf

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "Run this as root."
command -v apt-get >/dev/null || die "This script supports Debian and Ubuntu."

owner="$(ss -Hltnp '( sport = :80 or sport = :443 )' | grep -o '"[^"]*"' | sort -u | tr -d '"' | grep -vx nginx | head -1 || true)"
[[ -z "$owner" ]] || die "Port 80 or 443 is used by '$owner', not nginx. Point that proxy at Sentry instead, using deploy/nginx.conf as the example."

say "Checking packages"
missing=()
for p in nginx certbot curl xz-utils ca-certificates; do dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p"); done
if (( ${#missing[@]} )); then
  apt-get update -qq </dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" </dev/null
fi

say "Checking settings"
umask 022
id sentry >/dev/null 2>&1 || useradd --system --home-dir "$APP" --shell /usr/sbin/nologin sentry
mkdir -p "$APP/releases" /etc/sentry /var/www/sentry-acme
chmod 755 "$APP" "$APP/releases"
if [[ ! -f "$ENV_FILE" || "$REPLACE_ENV" == 1 ]]; then
  [[ -f "$SRC/uploaded.env" ]] || die "No settings on the server yet. Copy .env.example to .env, fill it in, and deploy again."
  install -m 600 -o root -g root "$SRC/uploaded.env" "$ENV_FILE"
  sed -i 's/\r$//' "$ENV_FILE"
  # Where the app lives is decided here, not in the file.
  sed -i -E '/^(PUBLIC_URL|HOST|DATA_DIR)=/d' "$ENV_FILE"
  printf '\nPUBLIC_URL=https://%s\n' "$DOMAIN" >> "$ENV_FILE"
fi
rm -f "$SRC/uploaded.env"
PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE" | tail -1)"
if [[ -z "$PORT" ]]; then PORT=4178; echo "PORT=$PORT" >> "$ENV_FILE"; fi
if ! systemctl is-active -q sentry && [[ -n "$(ss -Hltn "sport = :$PORT")" ]]; then
  die "Port $PORT is taken by another program. Change PORT in $ENV_FILE and deploy again."
fi

if [[ "$("$APP/node/bin/node" -v 2>/dev/null || true)" != "$NODE_VERSION" ]]; then
  say "Installing Node $NODE_VERSION for Sentry only"
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) die "Unsupported processor: $(uname -m)" ;; esac
  file="node-$NODE_VERSION-linux-$arch.tar.xz"
  tmp="$(mktemp -d)"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/$file" -o "$tmp/$file"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" -o "$tmp/sums"
  (cd "$tmp" && grep " $file\$" sums | sha256sum -c --quiet -) || die "The Node download is damaged."
  mkdir "$tmp/node"
  tar -xJf "$tmp/$file" -C "$tmp/node" --strip-components=1 --no-same-owner
  chmod 755 "$tmp/node"
  rm -rf "$APP/node.old"
  [[ -d "$APP/node" ]] && mv "$APP/node" "$APP/node.old"
  mv "$tmp/node" "$APP/node"
  rm -rf "$tmp" "$APP/node.old"
fi

say "Installing the app"
release="$APP/releases/$(date +%Y%m%d-%H%M%S)"
mkdir "$release"
cp -R "$SRC/server" "$SRC/public" "$SRC/package.json" "$SRC/package-lock.json" "$release/"
chmod -R u=rwX,go=rX "$release"
(cd "$release" && PATH="$APP/node/bin:$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error </dev/null)

previous="$(readlink -f "$APP/current" 2>/dev/null || true)"
install -m 644 "$SRC/deploy/sentry.service" /etc/systemd/system/sentry.service
systemctl daemon-reload
systemctl enable -q sentry

healthy() {
  for _ in $(seq 20); do
    curl -fsS -m 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  return 1
}
if systemctl is-active -q sentry; then
  # Stopped first, so the copy of the database is complete.
  systemctl stop sentry
  mkdir -p -m 700 /var/backups/sentry
  tar -C /var/lib -czf "/var/backups/sentry/$(date +%Y%m%d-%H%M%S).tar.gz" sentry
  ls -1t /var/backups/sentry/*.tar.gz | tail -n +11 | xargs -r rm --
fi
ln -sfn "$release" "$APP/current.new" && mv -T "$APP/current.new" "$APP/current"
systemctl restart sentry
if ! healthy; then
  journalctl -u sentry -n 30 --no-pager || true
  if [[ -n "$previous" && -d "$previous" ]]; then
    ln -sfn "$previous" "$APP/current.new" && mv -T "$APP/current.new" "$APP/current"
    systemctl restart sentry
    rm -rf "$release"
    die "The new version did not start. The previous one is running again."
  fi
  die "Sentry did not start. The log is above."
fi
ls -1dt "$APP"/releases/* | tail -n +4 | xargs -r rm -rf --

say "Setting up nginx and HTTPS"
render() { # $1: "http" for only the port 80 part, before there is a certificate
  local ipv6='/#ipv6/d'
  [[ -f /proc/net/if_inet6 ]] && ipv6='s/#ipv6 //'
  sed -e "s/__DOMAIN__/$DOMAIN/g" -e "s/__PORT__/$PORT/g" -e "$ipv6" "$SRC/deploy/nginx.conf" |
    if [[ "${1:-}" == http ]]; then awk '/^server \{/ { n++ } n < 2'; else cat; fi
}
mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled
grep -Rqs 'sites-enabled' /etc/nginx/nginx.conf || die "nginx.conf does not include sites-enabled. Add: include /etc/nginx/sites-enabled/*;"
apply_site() {
  local backup=''
  [[ -f "$SITE" ]] && backup="$(cat "$SITE")"
  render "${1:-}" > "$SITE"
  ln -sfn "$SITE" /etc/nginx/sites-enabled/sentry.conf
  if ! nginx -t 2>/tmp/sentry-nginx.log; then
    cat /tmp/sentry-nginx.log >&2
    if [[ -n "$backup" ]]; then printf '%s\n' "$backup" > "$SITE"; else rm -f "$SITE" /etc/nginx/sites-enabled/sentry.conf; fi
    die "nginx refused the configuration, so it was undone. Other sites are unaffected."
  fi
  systemctl enable -q nginx
  systemctl reload-or-restart nginx
}
if [[ ! -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]]; then
  apply_site http
  certbot certonly --webroot -w /var/www/sentry-acme -d "$DOMAIN" --non-interactive --agree-tos \
    --register-unsafely-without-email --deploy-hook 'systemctl reload nginx' </dev/null ||
    die "No certificate. Check that $DOMAIN points to this server and that port 80 is open."
fi
apply_site

# nginx reloads in the background, so the new site can take a moment to answer.
online() {
  for _ in $(seq 20); do
    curl -fsS -m 5 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/api/health" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  curl -sS -m 5 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/api/health" >/dev/null || true
  return 1
}
online || die "Sentry runs, but nginx does not reach it. The reason is above."
journalctl -u sentry -n 50 --no-pager -o cat | grep -E 'Email is ready|EMAIL IS NOT WORKING' | tail -1 || true
say "Done: https://$DOMAIN"
