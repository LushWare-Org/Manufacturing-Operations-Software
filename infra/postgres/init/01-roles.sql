-- Runs once when the local Postgres volume is first created.
-- Role model (see docs/03-technical-architecture.md §3.5):
--   postgres    : owner, runs migrations (bypasses RLS as superuser)
--   mom_app     : API runtime role, ROW LEVEL SECURITY enforced (tenant isolation)
--   mom_system  : background workers (outbox relay, cross-tenant jobs), BYPASSRLS
-- Passwords here are for local development only.

CREATE ROLE mom_app LOGIN PASSWORD 'mom_app';
CREATE ROLE mom_system LOGIN PASSWORD 'mom_system' BYPASSRLS;

CREATE DATABASE mom_test;

GRANT CONNECT ON DATABASE mom TO mom_app, mom_system;
GRANT CONNECT ON DATABASE mom_test TO mom_app, mom_system;
