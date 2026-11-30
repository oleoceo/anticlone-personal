SELECT current_database() = :'expected_db'
  AND session_user = 'anticlone'
  AND current_user = session_user
  AND current_user = pg_get_userbyid(datdba)
  AND (SELECT system_identifier::text FROM pg_control_system()) = :'system_identifier'
  AS target_ok
FROM pg_database
WHERE datname = current_database()
\gset
\if :target_ok
  \echo Titular e instância DEV confirmados.
\else
  DO $$ BEGIN RAISE EXCEPTION 'Identidade do titular, banco ou instância DEV divergente'; END $$;
\endif
