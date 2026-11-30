DO $$
BEGIN
  IF to_regclass('official_cta_inventory') IS NOT NULL THEN
    GRANT SELECT, INSERT ON official_cta_inventory TO anticlone_gateway;
    GRANT UPDATE (points, observed_at) ON official_cta_inventory TO anticlone_gateway;
    GRANT SELECT ON official_cta_inventory TO anticlone_admin;
  END IF;
END
$$;
