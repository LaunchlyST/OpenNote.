-- Desknoty Creator tables: defense in depth, same model as 20261118000000.
-- The server creates creator_* tables at start-up as the owner role. Default
-- privileges already deny anon/authenticated; this also enables RLS (no
-- policies = default deny for client roles; the owner bypasses RLS).
-- Safe to re-run: it only touches creator_* tables that exist.

-- UP
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'creator\_%'
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- DOWN (not needed: the server never relies on client-role access)
