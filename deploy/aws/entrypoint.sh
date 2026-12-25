#!/bin/sh
# Builds the database URLs from the parts ECS injects (host, generated passwords),
# so no full connection string with a password ever sits in a task definition.
set -e
enc() { node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$1"; }
DB_PORT="${DB_PORT:-5432}"
DB_NAME="${DB_NAME:-clinic_crm}"
if [ -z "$DATABASE_URL" ] && [ -n "$DB_HOST" ] && [ -n "$CRM_APP_PASSWORD" ]; then
  export DATABASE_URL="postgres://crm_app:$(enc "$CRM_APP_PASSWORD")@${DB_HOST}:${DB_PORT}/${DB_NAME}?sslmode=verify-full"
fi
if [ -z "$DATABASE_ADMIN_URL" ] && [ -n "$DB_HOST" ] && [ -n "$DB_ADMIN_PASSWORD" ]; then
  export DATABASE_ADMIN_URL="postgres://$(enc "${DB_ADMIN_USER:-postgres}"):$(enc "$DB_ADMIN_PASSWORD")@${DB_HOST}:${DB_PORT}/${DB_NAME}?sslmode=verify-full"
fi
unset DB_ADMIN_PASSWORD
exec "$@"
