-- One-time bootstrap of a Supabase project for the MOM services.
-- Run in the Supabase SQL editor (or psql as `postgres`) BEFORE the first migration.
-- See docs/runbooks/supabase.md.
--
-- Replace every <...-password> with a generated secret (e.g. `openssl rand -base64 32`)
-- and store them in your secret manager. Never commit real passwords.
--
-- Per service <svc>:
--   <svc>_app     API + event consumers. Row-level security enforced (tenant isolation).
--   <svc>_system  Outbox relay and cross-tenant jobs. Sees all tenants of *its own*
--                 tables through the `system_access` RLS policy (no BYPASSRLS needed).
-- Tables are owned by `postgres` (migrations). Grants are applied by each service's
-- migrations, so a role can only reach its own service's schemas.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'organization_app') THEN
    CREATE ROLE organization_app LOGIN PASSWORD '<organization-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'organization_system') THEN
    CREATE ROLE organization_system LOGIN PASSWORD '<organization-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'product_definition_app') THEN
    CREATE ROLE product_definition_app LOGIN PASSWORD '<product-definition-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'product_definition_system') THEN
    CREATE ROLE product_definition_system LOGIN PASSWORD '<product-definition-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'resources_app') THEN
    CREATE ROLE resources_app LOGIN PASSWORD '<resources-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'resources_system') THEN
    CREATE ROLE resources_system LOGIN PASSWORD '<resources-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'production_app') THEN
    CREATE ROLE production_app LOGIN PASSWORD '<production-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'production_system') THEN
    CREATE ROLE production_system LOGIN PASSWORD '<production-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'workforce_app') THEN
    CREATE ROLE workforce_app LOGIN PASSWORD '<workforce-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'workforce_system') THEN
    CREATE ROLE workforce_system LOGIN PASSWORD '<workforce-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inventory_app') THEN
    CREATE ROLE inventory_app LOGIN PASSWORD '<inventory-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inventory_system') THEN
    CREATE ROLE inventory_system LOGIN PASSWORD '<inventory-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_app') THEN
    CREATE ROLE maintenance_app LOGIN PASSWORD '<maintenance-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_system') THEN
    CREATE ROLE maintenance_system LOGIN PASSWORD '<maintenance-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'quality_app') THEN
    CREATE ROLE quality_app LOGIN PASSWORD '<quality-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'quality_system') THEN
    CREATE ROLE quality_system LOGIN PASSWORD '<quality-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procurement_app') THEN
    CREATE ROLE procurement_app LOGIN PASSWORD '<procurement-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procurement_system') THEN
    CREATE ROLE procurement_system LOGIN PASSWORD '<procurement-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'planning_app') THEN
    CREATE ROLE planning_app LOGIN PASSWORD '<planning-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'planning_system') THEN
    CREATE ROLE planning_system LOGIN PASSWORD '<planning-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'workflow_app') THEN
    CREATE ROLE workflow_app LOGIN PASSWORD '<workflow-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'workflow_system') THEN
    CREATE ROLE workflow_system LOGIN PASSWORD '<workflow-system-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cost_performance_app') THEN
    CREATE ROLE cost_performance_app LOGIN PASSWORD '<cost-performance-app-password>';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cost_performance_system') THEN
    CREATE ROLE cost_performance_system LOGIN PASSWORD '<cost-performance-system-password>';
  END IF;
END $$;

-- Service roles must not inherit Supabase's API privileges, and the Supabase API
-- roles must never reach MOM schemas. MOM schemas are NOT added to
-- "Exposed schemas" in Settings → API.
-- (Run again after migrations if you want to double-check: it is idempotent.)
DO $$
DECLARE s text;
BEGIN
  FOREACH s IN ARRAY ARRAY['organization', 'organization_platform',
                           'product_definition', 'product_definition_platform',
                           'resources', 'resources_platform',
                           'production', 'production_platform',
                           'workforce', 'workforce_platform',
                           'inventory', 'inventory_platform',
                           'maintenance', 'maintenance_platform',
                           'quality', 'quality_platform',
                           'procurement', 'procurement_platform',
                           'planning', 'planning_platform',
                           'workflow', 'workflow_platform',
                           'cost_performance', 'cost_performance_platform'] LOOP
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = s) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM anon, authenticated', s);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM anon, authenticated', s);
    END IF;
  END LOOP;
END $$;

-- Verification: which roles can touch MOM schemas? Expect only postgres and <svc>_* roles.
SELECT table_schema, grantee, string_agg(DISTINCT privilege_type, ',') AS privileges
FROM information_schema.role_table_grants
WHERE table_schema IN ('organization', 'organization_platform',
                       'product_definition', 'product_definition_platform',
                       'resources', 'resources_platform',
                       'production', 'production_platform',
                       'workforce', 'workforce_platform',
                       'inventory', 'inventory_platform',
                       'maintenance', 'maintenance_platform',
                       'quality', 'quality_platform',
                       'procurement', 'procurement_platform',
                       'planning', 'planning_platform',
                       'workflow', 'workflow_platform',
                       'cost_performance', 'cost_performance_platform')
GROUP BY 1, 2
ORDER BY 1, 2;
