#!/bin/sh
set -eu
mkdir -p /opt/keycloak/data/import
sed 's/"resetPasswordAllowed": true,/"resetPasswordAllowed": true, "smtpServer": {"host": "mailpit", "port": "1025", "from": "no-reply@nutriguard.local", "fromDisplayName": "NutriGuard AI", "ssl": "false", "starttls": "false", "auth": "false"},/' \
  /opt/keycloak/realm-src/realm-dev.json > /opt/keycloak/data/import/realm-dev.json
exec /opt/keycloak/bin/kc.sh start-dev --import-realm
