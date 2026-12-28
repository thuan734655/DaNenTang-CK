#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username postgres --dbname postgres <<'SQL'
\getenv migration_password MIGRATION_PASSWORD
\getenv app_password APP_PASSWORD
CREATE ROLE ng_migrate LOGIN PASSWORD :'migration_password';
CREATE ROLE ng_app LOGIN PASSWORD :'app_password';
CREATE DATABASE ng_catalog OWNER ng_migrate;
CREATE DATABASE ng_test OWNER ng_migrate;
SQL
