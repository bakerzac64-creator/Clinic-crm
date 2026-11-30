#!/usr/bin/env bash
# Starts a private Postgres, loads the fake demo clinics, then the app.
set -euo pipefail
cd "$(dirname "$0")/.."
PGBIN=$(ls -d /usr/lib/postgresql/*/bin | tail -1)
DATA=/tmp/pgdata
PGPORT="${PGPORT:-5432}"
rm -rf "$DATA"
"$PGBIN/initdb" -D "$DATA" -U postgres --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$DATA" -o "-c listen_addresses=127.0.0.1 -p $PGPORT -k /tmp" -l /tmp/pg.log -w start
"$PGBIN/createdb" -h 127.0.0.1 -p "$PGPORT" -U postgres clinic_crm

export CRM_APP_PASSWORD="$(head -c 24 /dev/urandom | base64 | tr -dc A-Za-z0-9)"
export DATABASE_ADMIN_URL="postgres://postgres@127.0.0.1:${PGPORT}/clinic_crm"
export DATABASE_URL="postgres://crm_app:${CRM_APP_PASSWORD}@127.0.0.1:${PGPORT}/clinic_crm"
export APP_ENCRYPTION_KEY="${APP_ENCRYPTION_KEY:-$(head -c 32 /dev/urandom | base64)}"
export APP_BASE_URL="${APP_BASE_URL:-${RENDER_EXTERNAL_URL:-http://localhost:10000}}"
export INBOUND_EMAIL_DOMAIN="${INBOUND_EMAIL_DOMAIN:-demo.invalid}"

./node_modules/.bin/tsx scripts/migrate.ts
./node_modules/.bin/tsx scripts/seed.ts >/dev/null
echo "Demo data loaded. Starting the app on port ${PORT}."
export HOSTNAME=0.0.0.0
exec node .next/standalone/server.js
