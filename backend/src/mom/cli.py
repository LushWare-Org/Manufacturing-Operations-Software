"""Admin CLI.

    uv run python -m mom.cli create-tenant --code ACME --name "Acme Fabrication"

Tenant creation is a provisioning operation (not a tenant-scoped command), so
it runs with the owner connection. It prints the tenant id to use in the
X-Tenant-Id header (dev auth) or in the IdP tenant claim (OIDC).
"""

from __future__ import annotations

import argparse
import sys
from datetime import UTC, datetime

from sqlalchemy import create_engine, insert, select

from mom.kernel.ids import uuid7
from mom.platform.org.tables import tenant
from mom.settings import get_settings


def create_tenant(code: str, name: str) -> None:
    engine = create_engine(get_settings().database_owner_url)
    code = code.strip().upper()
    with engine.begin() as conn:
        existing = conn.scalar(select(tenant.c.id).where(tenant.c.code == code))
        if existing:
            print(f"Tenant {code} already exists: {existing}")
            return
        tenant_id = uuid7()
        conn.execute(
            insert(tenant).values(id=tenant_id, code=code, name=name, created_at=datetime.now(UTC))
        )
    print(f"Created tenant {code}: {tenant_id}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="mom")
    sub = parser.add_subparsers(dest="cmd", required=True)
    ct = sub.add_parser("create-tenant", help="Provision a tenant")
    ct.add_argument("--code", required=True)
    ct.add_argument("--name", required=True)
    args = parser.parse_args(argv)

    if args.cmd == "create-tenant":
        create_tenant(args.code, args.name)
    return 0


if __name__ == "__main__":
    sys.exit(main())
