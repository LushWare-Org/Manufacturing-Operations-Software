-- Database-per-service setup for local development and CI (docs/09 §9.6).
-- Idempotent: safe to re-run with
--   docker compose exec -T postgres psql -U postgres -f /docker-entrypoint-initdb.d/01-service-databases.sql
--
-- For each service <svc>:
--   databases  mom_<svc>, mom_<svc>_test   (owner: postgres, runs migrations)
--   roles      <svc>_app     LOGIN, RLS enforced  (API + consumers)
--              <svc>_system  LOGIN, all tenants via RLS policy system_access (relay, jobs)
-- A service's roles can connect only to that service's databases.
-- Passwords are for local development only.

SELECT 'CREATE DATABASE ' || db
FROM unnest(ARRAY[
  'mom_organization', 'mom_organization_test',
  'mom_product_definition', 'mom_product_definition_test',
  'mom_resources', 'mom_resources_test',
  'mom_production', 'mom_production_test',
  'mom_workforce', 'mom_workforce_test',
  'mom_inventory', 'mom_inventory_test',
  'mom_maintenance', 'mom_maintenance_test',
  'mom_quality', 'mom_quality_test',
  'mom_procurement', 'mom_procurement_test',
  'mom_planning', 'mom_planning_test',
  'mom_workflow', 'mom_workflow_test',
  'mom_cost_performance', 'mom_cost_performance_test'
]) AS db
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = db)
\gexec

DO $$
DECLARE
  svc text;
BEGIN
  FOREACH svc IN ARRAY ARRAY['organization', 'product_definition', 'resources', 'production', 'workforce', 'inventory', 'maintenance', 'quality', 'procurement', 'planning', 'workflow', 'cost_performance'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = svc || '_app') THEN
      EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', svc || '_app', svc || '_app');
    ELSE
      EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', svc || '_app', svc || '_app');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = svc || '_system') THEN
      EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', svc || '_system', svc || '_system');
    ELSE
      EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', svc || '_system', svc || '_system');
    END IF;
    EXECUTE format('REVOKE CONNECT ON DATABASE %I, %I FROM PUBLIC', 'mom_' || svc, 'mom_' || svc || '_test');
    EXECUTE format('GRANT CONNECT ON DATABASE %I, %I TO %I, %I',
                   'mom_' || svc, 'mom_' || svc || '_test', svc || '_app', svc || '_system');
  END LOOP;
END $$;
