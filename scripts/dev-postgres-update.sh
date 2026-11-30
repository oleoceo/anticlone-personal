#!/bin/bash -p
set -euo pipefail
PATH=/usr/bin:/bin
unset CDPATH

if [[ $# -ne 4 || ! ${1:-} =~ ^(preflight|apply)$ || ! ${3:-} =~ ^[0-9]{19,20}$ || ! ${4:-} =~ ^[0-9]{3}$ ]]; then
  echo 'Uso: dev-postgres-update.sh {preflight|apply} /diretorio-privado/titular.pgpass IDENTIFICADOR_DEV VERSAO' >&2
  exit 2
fi

passfile=$2
passdir=$(dirname -- "$passfile")
if [[ $passfile != /* || -L $passfile || ! -f $passfile || ! -O $passfile ||
      -L $passdir || ! -O $passdir ||
      $(stat -c '%a' -- "$passfile") != 600 || $(stat -c '%a' -- "$passdir") != 700 ]]; then
  echo 'Use um passfile regular 0600 em diretório privado 0700, ambos sob a identidade de custódia.' >&2
  exit 2
fi

sql_dir=$(cd -- "$(dirname -- "$0")/../infra/postgres/dev" && pwd)
release_sql="$sql_dir/$4.sql"
if [[ ! -f $release_sql ]]; then
  echo 'Versão sem procedimento de atualização DEV.' >&2
  exit 2
fi

apply=false
transaction='SET TRANSACTION READ ONLY'
if [[ $1 == apply ]]; then
  apply=true
  transaction='SET TRANSACTION READ WRITE'
fi

env -i PATH=/usr/bin:/bin LC_ALL=C PGPASSFILE="$passfile" \
  /usr/lib/postgresql/16/bin/psql -Xw \
  --dbname='host=127.0.0.1 port=55432 dbname=anticlone user=anticlone connect_timeout=5 require_auth=scram-sha-256' \
  --set=ON_ERROR_STOP=1 --set=expected_db=anticlone --set=system_identifier="$3" \
  --set=apply="$apply" --single-transaction --command="$transaction" \
  --command="SET LOCAL search_path TO public; SET LOCAL lock_timeout TO '5s'; SET LOCAL statement_timeout TO '60s'" \
  --file="$sql_dir/check-target.sql" \
  --file="$sql_dir/lock-update.sql" \
  --file="$release_sql"

printf '%s DEV %s confirmado\n' "$1" "$4"
