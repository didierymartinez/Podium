-- Integración con AlDía (#84): tablas por escuela.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['aldia_links', 'aldia_states', 'aldia_events', 'aldia_payments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (school_id = app_school_id()) WITH CHECK (school_id = app_school_id())',
      t
    );
  END LOOP;
END
$$;
--> statement-breakpoint
-- El webhook de AlDía llega sin sesión: solo trae el negocio. Esta función devuelve la escuela conectada
-- a ese negocio y nada más.
CREATE OR REPLACE FUNCTION aldia_school_for_business(p_business_id uuid) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT school_id FROM aldia_links WHERE business_id = p_business_id $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION aldia_school_for_business(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION aldia_school_for_business(uuid) TO podium_app;
