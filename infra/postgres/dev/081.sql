SELECT to_regprocedure('public.expire_observed_facts(text)') IS NOT NULL
  AND EXISTS (SELECT FROM pg_trigger
    WHERE tgname = 'observed_actions_expiry_guard' AND tgenabled IN ('O', 'A')
      AND tgrelid = to_regclass('public.observed_action_facts'))
  AND to_regclass('public.official_cta_inventory') IS NULL
  AND (SELECT count(*) FROM pg_roles
    WHERE rolname IN ('anticlone_gateway', 'anticlone_admin') AND NOT rolcanlogin) = 2
  AND NOT EXISTS (SELECT FROM pg_default_acl AS defaults
    CROSS JOIN LATERAL aclexplode(defaults.defaclacl) AS privilege
    WHERE defaults.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
      AND defaults.defaclobjtype = 'r'
      AND defaults.defaclnamespace IN (0, 'public'::regnamespace)
      AND privilege.grantee <> defaults.defaclrole)
  AS ready
\gset
\if :ready
  \echo 081 pendente, guarda 080 ativa e grupos de serviço presentes.
\else
  DO $$ BEGIN RAISE EXCEPTION '081 requer guarda 080 ativa, grupos restritos, inventário oficial ausente e ACLs padrão sem concessões externas'; END $$;
\endif

\if :apply
  \ir ../../081_official_cta_inventory.sql
  \ir ../official-cta-inventory-grants.sql
\endif
