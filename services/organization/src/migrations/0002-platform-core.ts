/**
 * Platform Core (docs/DEV_SECTIONS/A-platform-core.md §3–4).
 *
 * Organizations (tenant) and plants (site) are extended; profiles, memberships,
 * invitations, RBAC, departments, documents and notifications are added, with
 * composite tenant foreign keys, RLS policies that check membership and
 * permissions in the database, least-privilege grants and the permission catalog.
 *
 * Session settings read by the policies (set per transaction by the service kit):
 *   app.tenant_id   active organization ('' = none)
 *   app.user_id     acting user
 *   app.user_email  acting user's verified email (lower case)
 */
import type { Migration } from '@mom/service-kit';

const ADDRESS_COLUMNS = `
  address_line_1 varchar(200),
  address_line_2 varchar(200),
  city varchar(100),
  state_or_province varchar(100),
  postal_code varchar(20),
  country_code varchar(2)`;

/** [code, description, scope] — the catalog as of this migration (never edit; add new migrations). */
const PERMISSIONS: [string, string, 'org' | 'site'][] = [
  ['organization.org.read', 'View the organization profile', 'org'],
  ['organization.org.update', 'Edit the organization profile, logo and settings', 'org'],
  ['organization.site.read', 'View plants', 'site'],
  ['organization.site.create', 'Create plants', 'org'],
  ['organization.site.update', 'Edit plants', 'site'],
  ['organization.site.change_status', 'Activate or deactivate plants', 'site'],
  ['organization.department.read', 'View departments', 'site'],
  ['organization.department.create', 'Create departments', 'site'],
  ['organization.department.update', 'Edit departments', 'site'],
  ['organization.department.change_status', 'Activate or deactivate departments', 'site'],
  ['organization.member.read', 'View members and invitations', 'org'],
  ['organization.member.invite', 'Invite people and revoke invitations', 'org'],
  ['organization.member.update', 'Suspend or reactivate members', 'org'],
  ['organization.member.remove', 'Remove members', 'org'],
  ['organization.role.read', 'View roles and permissions', 'org'],
  ['organization.role.manage', 'Create, edit and delete roles', 'org'],
  ['organization.role.assign', 'Assign roles to members', 'org'],
  ['organization.document.read', 'View and download documents', 'site'],
  ['organization.document.upload', 'Upload documents and new versions, edit metadata', 'site'],
  ['organization.document.archive', 'Archive and restore documents', 'site'],
  ['organization.audit.read', 'View the audit log', 'org'],
  ['organization.event.read', 'Read the organization event feed', 'org'],
  ['product_definition.item.read', 'View items', 'org'],
  ['product_definition.item.create', 'Create items', 'org'],
  ['product_definition.item.update', 'Edit items', 'org'],
  ['product_definition.item.change_status', 'Block, unblock or obsolete items', 'org'],
  ['product_definition.event.read', 'Read the product definition event feed', 'org'],
  ['product_definition.audit.read', 'View the product definition audit log', 'org'],
];

const ORG_TABLES = [
  'organization.tenant',
  'organization.site',
  'organization.profile',
  'organization.member',
  'organization.permission',
  'organization.role',
  'organization.role_permission',
  'organization.member_role',
  'organization.invitation',
  'organization.department',
  'organization.document',
  'organization.document_version',
  'organization.notification',
];

export const platformCore: Migration = {
  id: '0002_platform_core',
  async up(m) {
    const app = m.appRole;
    const system = m.systemRole;
    await m.extendAuditRecord();

    // -- organizations (tenant) -------------------------------------------------------------
    await m.exec(`
      ALTER TABLE organization.tenant
        ADD COLUMN legal_name varchar(200),
        ADD COLUMN industry varchar(40),
        ADD COLUMN company_size varchar(20),
        ADD COLUMN email varchar(254),
        ADD COLUMN phone varchar(40),
        ADD COLUMN website varchar(300),
        ADD COLUMN tax_registration_number varchar(50),
        ADD COLUMN logo_path varchar(500),
        ADD COLUMN ${ADDRESS_COLUMNS.trim().split(',\n').join(',\n        ADD COLUMN ')},
        ADD COLUMN time_zone varchar(64) NOT NULL DEFAULT 'UTC',
        ADD COLUMN default_currency varchar(3) NOT NULL DEFAULT 'USD',
        ADD COLUMN settings jsonb NOT NULL DEFAULT '{}',
        ADD COLUMN updated_at timestamptz,
        ADD COLUMN created_by uuid,
        ADD COLUMN updated_by uuid`);
    await m.exec('UPDATE organization.tenant SET updated_at = created_at');
    await m.exec(`
      ALTER TABLE organization.tenant
        ALTER COLUMN updated_at SET NOT NULL,
        ADD CONSTRAINT ck_tenant_self CHECK (tenant_id = id),
        ADD CONSTRAINT ck_tenant_status CHECK (status IN ('active', 'suspended')),
        ADD CONSTRAINT ck_tenant_company_size CHECK (company_size IN ('1-10', '11-50', '51-200', '201-500', '501-1000', '1000+')),
        ADD CONSTRAINT ck_tenant_country_code CHECK (country_code ~ '^[A-Z]{2}$'),
        ADD CONSTRAINT ck_tenant_default_currency CHECK (default_currency ~ '^[A-Z]{3}$'),
        ADD CONSTRAINT ck_tenant_settings CHECK (jsonb_typeof(settings) = 'object')`);

    // -- plants (site) ----------------------------------------------------------------------
    await m.exec(`
      ALTER TABLE organization.site
        ADD COLUMN site_type varchar(20) NOT NULL DEFAULT 'plant',
        ADD COLUMN description text,
        ADD COLUMN email varchar(254),
        ADD COLUMN phone varchar(40),
        ADD COLUMN ${ADDRESS_COLUMNS.trim().split(',\n').join(',\n        ADD COLUMN ')},
        ADD COLUMN created_by uuid,
        ADD COLUMN updated_by uuid`);
    // Carry over the free-form address (same key names, or the common short forms).
    await m.exec(`
      UPDATE organization.site SET
        address_line_1 = left(COALESCE(address->>'address_line_1', address->>'line1', address->>'street'), 200),
        address_line_2 = left(COALESCE(address->>'address_line_2', address->>'line2'), 200),
        city = left(address->>'city', 100),
        state_or_province = left(COALESCE(address->>'state_or_province', address->>'state', address->>'region'), 100),
        postal_code = left(COALESCE(address->>'postal_code', address->>'zip'), 20),
        country_code = CASE WHEN upper(COALESCE(address->>'country_code', address->>'country', '')) ~ '^[A-Z]{2}$'
                            THEN upper(COALESCE(address->>'country_code', address->>'country')) END`);
    await m.exec('ALTER TABLE organization.site DROP COLUMN address');
    await m.exec(`
      ALTER TABLE organization.site
        ADD CONSTRAINT uq_site_tenant_id_id UNIQUE (tenant_id, id),
        ADD CONSTRAINT fk_site_tenant FOREIGN KEY (tenant_id) REFERENCES organization.tenant (id),
        ADD CONSTRAINT ck_site_status CHECK (status IN ('active', 'inactive')),
        ADD CONSTRAINT ck_site_type CHECK (site_type IN ('plant', 'warehouse', 'office', 'other')),
        ADD CONSTRAINT ck_site_country_code CHECK (country_code ~ '^[A-Z]{2}$')`);

    // -- profiles (one per Supabase Auth user; no tenant) -----------------------------------
    await m.exec(`
      CREATE TABLE organization.profile (
        id uuid NOT NULL,
        email varchar(254) NOT NULL,
        full_name varchar(200) NOT NULL DEFAULT '',
        phone varchar(40),
        avatar_path varchar(500),
        locale varchar(10) NOT NULL DEFAULT 'en',
        time_zone varchar(64),
        preferences jsonb NOT NULL DEFAULT '{}',
        status varchar(20) NOT NULL DEFAULT 'active',
        last_seen_at timestamptz,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_profile PRIMARY KEY (id),
        CONSTRAINT ck_profile_email CHECK (email = lower(email)),
        CONSTRAINT ck_profile_status CHECK (status IN ('active', 'deactivated')),
        CONSTRAINT ck_profile_preferences CHECK (jsonb_typeof(preferences) = 'object')
      )`);
    await m.exec('CREATE INDEX ix_profile_email ON organization.profile (email)');

    // -- memberships ------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE organization.member (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        user_id uuid NOT NULL,
        status varchar(20) NOT NULL,
        joined_at timestamptz NOT NULL,
        invited_by uuid,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        created_by uuid,
        updated_by uuid,
        CONSTRAINT pk_member PRIMARY KEY (id),
        CONSTRAINT uq_member_tenant_id_user_id UNIQUE (tenant_id, user_id),
        CONSTRAINT uq_member_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT fk_member_tenant FOREIGN KEY (tenant_id) REFERENCES organization.tenant (id),
        CONSTRAINT fk_member_profile FOREIGN KEY (user_id) REFERENCES organization.profile (id),
        CONSTRAINT ck_member_status CHECK (status IN ('active', 'suspended', 'removed'))
      )`);
    await m.exec('CREATE INDEX ix_member_user_id ON organization.member (user_id)');

    // -- RBAC -------------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE organization.permission (
        code varchar(100) NOT NULL,
        module varchar(50) NOT NULL,
        resource varchar(50) NOT NULL,
        action varchar(50) NOT NULL,
        description varchar(300) NOT NULL,
        scope varchar(10) NOT NULL,
        CONSTRAINT pk_permission PRIMARY KEY (code),
        CONSTRAINT ck_permission_code CHECK (code = module || '.' || resource || '.' || action),
        CONSTRAINT ck_permission_parts CHECK (module ~ '^[a-z][a-z_]*$' AND resource ~ '^[a-z][a-z_]*$' AND action ~ '^[a-z][a-z_]*$'),
        CONSTRAINT ck_permission_scope CHECK (scope IN ('org', 'site'))
      )`);
    await m.exec(`
      CREATE TABLE organization.role (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(50) NOT NULL,
        name varchar(100) NOT NULL,
        description text,
        is_system boolean NOT NULL DEFAULT false,
        all_permissions boolean NOT NULL DEFAULT false,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        created_by uuid,
        updated_by uuid,
        CONSTRAINT pk_role PRIMARY KEY (id),
        CONSTRAINT uq_role_tenant_id_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_role_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT fk_role_tenant FOREIGN KEY (tenant_id) REFERENCES organization.tenant (id),
        CONSTRAINT ck_role_code CHECK (code ~ '^[a-z][a-z0-9_]{1,49}$'),
        CONSTRAINT ck_role_all_permissions_system CHECK (NOT all_permissions OR is_system)
      )`);
    await m.exec(`
      CREATE TABLE organization.role_permission (
        tenant_id uuid NOT NULL,
        role_id uuid NOT NULL,
        permission_code varchar(100) NOT NULL,
        CONSTRAINT pk_role_permission PRIMARY KEY (role_id, permission_code),
        CONSTRAINT fk_role_permission_role FOREIGN KEY (tenant_id, role_id)
          REFERENCES organization.role (tenant_id, id) ON DELETE CASCADE,
        CONSTRAINT fk_role_permission_permission FOREIGN KEY (permission_code)
          REFERENCES organization.permission (code) ON UPDATE CASCADE
      )`);
    await m.exec(`
      CREATE TABLE organization.member_role (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        member_id uuid NOT NULL,
        role_id uuid NOT NULL,
        site_id uuid,
        assigned_at timestamptz NOT NULL,
        assigned_by uuid,
        CONSTRAINT pk_member_role PRIMARY KEY (id),
        CONSTRAINT uq_member_role_assignment UNIQUE NULLS NOT DISTINCT (member_id, role_id, site_id),
        CONSTRAINT fk_member_role_member FOREIGN KEY (tenant_id, member_id)
          REFERENCES organization.member (tenant_id, id),
        CONSTRAINT fk_member_role_role FOREIGN KEY (tenant_id, role_id)
          REFERENCES organization.role (tenant_id, id),
        CONSTRAINT fk_member_role_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES organization.site (tenant_id, id)
      )`);
    await m.exec(
      'CREATE INDEX ix_member_role_tenant_id_role_id ON organization.member_role (tenant_id, role_id)',
    );

    // -- invitations ------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE organization.invitation (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        email varchar(254) NOT NULL,
        role_id uuid NOT NULL,
        site_id uuid,
        status varchar(20) NOT NULL,
        message text,
        expires_at timestamptz NOT NULL,
        invited_by uuid NOT NULL,
        responded_at timestamptz,
        responded_by uuid,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_invitation PRIMARY KEY (id),
        CONSTRAINT fk_invitation_tenant FOREIGN KEY (tenant_id) REFERENCES organization.tenant (id),
        CONSTRAINT fk_invitation_role FOREIGN KEY (tenant_id, role_id)
          REFERENCES organization.role (tenant_id, id),
        CONSTRAINT fk_invitation_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES organization.site (tenant_id, id),
        CONSTRAINT ck_invitation_email CHECK (email = lower(email)),
        CONSTRAINT ck_invitation_status CHECK (status IN ('pending', 'accepted', 'declined', 'revoked', 'expired'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_invitation_pending_email ON organization.invitation (tenant_id, email) WHERE status = 'pending'`,
    );
    await m.exec(
      `CREATE INDEX ix_invitation_email_pending ON organization.invitation (email) WHERE status = 'pending'`,
    );

    // -- departments ------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE organization.department (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid,
        parent_id uuid,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        created_by uuid,
        updated_by uuid,
        CONSTRAINT pk_department PRIMARY KEY (id),
        CONSTRAINT uq_department_tenant_id_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_department_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT fk_department_tenant FOREIGN KEY (tenant_id) REFERENCES organization.tenant (id),
        CONSTRAINT fk_department_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES organization.site (tenant_id, id),
        CONSTRAINT fk_department_parent FOREIGN KEY (tenant_id, parent_id)
          REFERENCES organization.department (tenant_id, id),
        CONSTRAINT ck_department_not_own_parent CHECK (parent_id IS NULL OR parent_id <> id),
        CONSTRAINT ck_department_status CHECK (status IN ('active', 'inactive'))
      )`);
    await m.exec(
      'CREATE INDEX ix_department_tenant_id_site_id ON organization.department (tenant_id, site_id)',
    );
    await m.exec('CREATE INDEX ix_department_parent_id ON organization.department (parent_id)');
    // Hierarchy rules the application also checks; the trigger guarantees them.
    await m.exec(`
      CREATE FUNCTION organization.check_department_hierarchy() RETURNS trigger
      LANGUAGE plpgsql SET search_path = '' AS $$
      DECLARE
        parent record;
        cursor_id uuid;
        depth integer := 1;
      BEGIN
        IF NEW.parent_id IS NULL THEN
          RETURN NEW;
        END IF;
        SELECT id, site_id, status INTO parent
          FROM organization.department WHERE id = NEW.parent_id AND tenant_id = NEW.tenant_id;
        IF parent.site_id IS NOT NULL AND parent.site_id IS DISTINCT FROM NEW.site_id THEN
          RAISE EXCEPTION 'parent department belongs to another plant'
            USING ERRCODE = '23514', CONSTRAINT = 'ck_department_hierarchy_scope';
        END IF;
        IF parent.status <> 'active' AND (TG_OP = 'INSERT' OR NEW.parent_id IS DISTINCT FROM OLD.parent_id) THEN
          RAISE EXCEPTION 'parent department is inactive'
            USING ERRCODE = '23514', CONSTRAINT = 'ck_department_hierarchy_active';
        END IF;
        cursor_id := NEW.parent_id;
        WHILE cursor_id IS NOT NULL LOOP
          IF cursor_id = NEW.id THEN
            RAISE EXCEPTION 'department hierarchy would contain a cycle'
              USING ERRCODE = '23514', CONSTRAINT = 'ck_department_hierarchy_cycle';
          END IF;
          depth := depth + 1;
          IF depth > 6 THEN
            RAISE EXCEPTION 'department hierarchy is deeper than 6 levels'
              USING ERRCODE = '23514', CONSTRAINT = 'ck_department_hierarchy_depth';
          END IF;
          SELECT d.parent_id INTO cursor_id FROM organization.department d WHERE d.id = cursor_id;
        END LOOP;
        RETURN NEW;
      END $$`);
    await m.exec(`
      CREATE TRIGGER trg_department_hierarchy
        BEFORE INSERT OR UPDATE OF parent_id, site_id ON organization.department
        FOR EACH ROW EXECUTE FUNCTION organization.check_department_hierarchy()`);

    // -- documents --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE organization.document (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid,
        title varchar(200) NOT NULL,
        description text,
        document_type varchar(40) NOT NULL,
        status varchar(20) NOT NULL,
        current_version_id uuid,
        current_version_no integer NOT NULL DEFAULT 0,
        entity_type varchar(50),
        entity_id uuid,
        metadata jsonb NOT NULL DEFAULT '{}',
        archived_at timestamptz,
        archived_by uuid,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        created_by uuid,
        updated_by uuid,
        CONSTRAINT pk_document PRIMARY KEY (id),
        CONSTRAINT uq_document_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT fk_document_tenant FOREIGN KEY (tenant_id) REFERENCES organization.tenant (id),
        CONSTRAINT fk_document_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES organization.site (tenant_id, id),
        CONSTRAINT ck_document_status CHECK (status IN ('pending', 'active', 'archived')),
        CONSTRAINT ck_document_entity_pair CHECK ((entity_type IS NULL) = (entity_id IS NULL)),
        CONSTRAINT ck_document_metadata CHECK (jsonb_typeof(metadata) = 'object')
      )`);
    await m.exec(
      'CREATE INDEX ix_document_tenant_id_site_id ON organization.document (tenant_id, site_id)',
    );
    await m.exec(
      'CREATE INDEX ix_document_entity ON organization.document (tenant_id, entity_type, entity_id)',
    );
    await m.exec(
      'CREATE INDEX ix_document_tenant_id_status ON organization.document (tenant_id, status)',
    );
    await m.exec(`
      CREATE TABLE organization.document_version (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        document_id uuid NOT NULL,
        version_no integer NOT NULL,
        file_name varchar(255) NOT NULL,
        original_file_name varchar(255) NOT NULL,
        storage_bucket varchar(100) NOT NULL,
        storage_path varchar(500) NOT NULL,
        mime_type varchar(150) NOT NULL,
        size_bytes bigint NOT NULL,
        status varchar(20) NOT NULL,
        uploaded_by uuid NOT NULL,
        created_at timestamptz NOT NULL,
        uploaded_at timestamptz,
        CONSTRAINT pk_document_version PRIMARY KEY (id),
        CONSTRAINT uq_document_version_document_id_version_no UNIQUE (document_id, version_no),
        CONSTRAINT uq_document_version_storage_path UNIQUE (storage_bucket, storage_path),
        CONSTRAINT fk_document_version_document FOREIGN KEY (tenant_id, document_id)
          REFERENCES organization.document (tenant_id, id),
        CONSTRAINT ck_document_version_size CHECK (size_bytes > 0),
        CONSTRAINT ck_document_version_status CHECK (status IN ('pending', 'uploaded'))
      )`);

    // -- notifications ----------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE organization.notification (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        recipient_user_id uuid NOT NULL,
        notification_type varchar(50) NOT NULL,
        title varchar(200) NOT NULL,
        body text,
        resource_type varchar(100),
        resource_id uuid,
        read_at timestamptz,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_notification PRIMARY KEY (id),
        CONSTRAINT fk_notification_tenant FOREIGN KEY (tenant_id) REFERENCES organization.tenant (id),
        CONSTRAINT fk_notification_recipient FOREIGN KEY (recipient_user_id) REFERENCES organization.profile (id)
      )`);
    await m.exec(
      'CREATE INDEX ix_notification_recipient ON organization.notification (recipient_user_id, id DESC)',
    );
    await m.exec(
      'CREATE INDEX ix_notification_recipient_unread ON organization.notification (recipient_user_id) WHERE read_at IS NULL',
    );

    // -- permission catalog -----------------------------------------------------------------
    for (const [code, description, scope] of PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }

    // -- session + authorization helpers (used by RLS policies) -----------------------------
    await m.exec(`
      CREATE FUNCTION organization.current_tenant_id() RETURNS uuid
      LANGUAGE sql STABLE SET search_path = '' AS $$
        SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$`);
    await m.exec(`
      CREATE FUNCTION organization.current_user_id() RETURNS uuid
      LANGUAGE sql STABLE SET search_path = '' AS $$
        SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$`);
    await m.exec(`
      CREATE FUNCTION organization.current_user_email() RETURNS text
      LANGUAGE sql STABLE SET search_path = '' AS $$
        SELECT NULLIF(lower(current_setting('app.user_email', true)), '') $$`);
    // SECURITY DEFINER: these read RLS-protected tables on behalf of the policies
    // (as the table owner), which also avoids policy recursion. They only ever
    // answer questions about the *calling* user (session settings), take no
    // identifiers that widen access, and use no dynamic SQL.
    await m.exec(`
      CREATE FUNCTION organization.is_member(p_tenant uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT EXISTS (
          SELECT 1 FROM organization.member m
          JOIN organization.tenant t ON t.id = m.tenant_id
          WHERE m.tenant_id = p_tenant
            AND m.user_id = organization.current_user_id()
            AND m.status = 'active'
            AND t.status = 'active') $$`);
    await m.exec(`
      CREATE FUNCTION organization.has_permission(p_permission text, p_site uuid DEFAULT NULL) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT EXISTS (
          SELECT 1
            FROM organization.member m
            JOIN organization.tenant t ON t.id = m.tenant_id AND t.status = 'active'
            JOIN organization.member_role mr ON mr.member_id = m.id
            JOIN organization.role r ON r.id = mr.role_id
           WHERE m.tenant_id = organization.current_tenant_id()
             AND m.user_id = organization.current_user_id()
             AND m.status = 'active'
             AND (mr.site_id IS NULL OR mr.site_id = p_site)
             AND (r.all_permissions OR EXISTS (
                   SELECT 1 FROM organization.role_permission rp
                    WHERE rp.role_id = r.id AND rp.permission_code = p_permission))) $$`);
    await m.exec(`
      CREATE FUNCTION organization.in_org_bootstrap() RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT EXISTS (
          SELECT 1 FROM organization.tenant t
           WHERE t.id = organization.current_tenant_id()
             AND t.created_by = organization.current_user_id()
             AND t.version = 1
             AND t.xmin::text = (pg_current_xact_id()::xid)::text) $$`);
    await m.exec(`
      CREATE FUNCTION organization.invited_to(p_role uuid, p_site uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT EXISTS (
          SELECT 1 FROM organization.invitation i
           WHERE i.tenant_id = organization.current_tenant_id()
             AND i.email = organization.current_user_email()
             AND i.status = 'pending'
             AND i.expires_at > now()
             AND (p_role IS NULL OR (i.role_id = p_role AND i.site_id IS NOT DISTINCT FROM p_site))) $$`);
    await m.exec(`
      CREATE FUNCTION organization.owns_member(p_member uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT EXISTS (SELECT 1 FROM organization.member m
                        WHERE m.id = p_member AND m.user_id = organization.current_user_id()) $$`);
    // Self-service views across organizations. Each one answers only for the calling
    // user (session settings); none takes an identifier that could widen access.
    await m.exec(`
      CREATE FUNCTION organization.my_access()
      RETURNS TABLE (member_id uuid, member_status text, tenant_status text, role_code text,
                     all_permissions boolean, site_id uuid, permission_code text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT m.id, m.status::text, t.status::text, r.code::text, r.all_permissions,
               mr.site_id, rp.permission_code::text
          FROM organization.member m
          JOIN organization.tenant t ON t.id = m.tenant_id
          LEFT JOIN organization.member_role mr ON mr.member_id = m.id
          LEFT JOIN organization.role r ON r.id = mr.role_id
          LEFT JOIN organization.role_permission rp ON rp.role_id = r.id
         WHERE m.tenant_id = organization.current_tenant_id()
           AND m.user_id = organization.current_user_id() $$`);
    await m.exec(`
      CREATE FUNCTION organization.my_organizations()
      RETURNS TABLE (id uuid, code text, name text, status text, membership_status text, roles text[])
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT t.id, t.code::text, t.name::text, t.status::text, m.status::text,
               COALESCE(array_agg(DISTINCT r.name::text) FILTER (WHERE r.id IS NOT NULL), '{}')
          FROM organization.member m
          JOIN organization.tenant t ON t.id = m.tenant_id
          LEFT JOIN organization.member_role mr ON mr.member_id = m.id
          LEFT JOIN organization.role r ON r.id = mr.role_id
         WHERE m.user_id = organization.current_user_id()
           AND m.status IN ('active', 'suspended')
         GROUP BY t.id, t.code, t.name, t.status, m.status
         ORDER BY t.name $$`);
    await m.exec(`
      CREATE FUNCTION organization.my_invitations()
      RETURNS TABLE (id uuid, tenant_id uuid, organization_name text, email text, role_id uuid,
                     role_name text, site_id uuid, status text, message text, expires_at timestamptz,
                     invited_by uuid, invited_by_name text, created_at timestamptz, version integer)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT i.id, i.tenant_id, t.name::text, i.email::text, i.role_id, r.name::text, i.site_id,
               i.status::text, i.message, i.expires_at, i.invited_by,
               NULLIF(p.full_name::text, ''), i.created_at, i.version
          FROM organization.invitation i
          JOIN organization.tenant t ON t.id = i.tenant_id AND t.status = 'active'
          JOIN organization.role r ON r.id = i.role_id
          LEFT JOIN organization.profile p ON p.id = i.invited_by
         WHERE i.email = organization.current_user_email()
           AND i.status = 'pending'
           AND i.expires_at > now()
         ORDER BY i.created_at DESC $$`);
    for (const fn of [
      'my_access()',
      'my_organizations()',
      'my_invitations()',
      'current_tenant_id()',
      'current_user_id()',
      'current_user_email()',
      'is_member(uuid)',
      'has_permission(text, uuid)',
      'in_org_bootstrap()',
      'invited_to(uuid, uuid)',
      'owns_member(uuid)',
      'check_department_hierarchy()',
    ]) {
      await m.exec(`REVOKE ALL ON FUNCTION organization.${fn} FROM PUBLIC`);
      await m.exec(`GRANT EXECUTE ON FUNCTION organization.${fn} TO ${app}, ${system}`);
    }

    // -- row-level security -----------------------------------------------------------------
    // Replace the original single tenant policies on tenant and site with per-command ones.
    await m.exec('DROP POLICY tenant_isolation ON organization.tenant');
    await m.exec('DROP POLICY tenant_isolation ON organization.site');
    for (const table of ORG_TABLES) {
      await m.exec(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      if (table !== 'organization.tenant' && table !== 'organization.site') {
        await m.exec(
          `CREATE POLICY system_access ON ${table} TO ${system} USING (true) WITH CHECK (true)`,
        );
      }
    }
    const T = 'tenant_id = (SELECT organization.current_tenant_id())';
    const MEMBER = '(SELECT organization.is_member(organization.current_tenant_id()))';
    const can = (p: string) => `(SELECT organization.has_permission('${p}'))`;
    const canAt = (p: string, site = 'site_id') =>
      `(${can(p)} OR (${site} IS NOT NULL AND organization.has_permission('${p}', ${site})))`;
    const BOOT = '(SELECT organization.in_org_bootstrap())';
    const ME = '(SELECT organization.current_user_id())';
    const policies: [string, string, string, string | null, string | null][] = [
      // [table, policy, command, USING, WITH CHECK]
      [
        'tenant',
        'member_read',
        'SELECT',
        `organization.is_member(id) OR (id = (SELECT organization.current_tenant_id()) AND ${BOOT})`,
        null,
      ],
      [
        'tenant',
        'self_service_create',
        'INSERT',
        null,
        `id = (SELECT organization.current_tenant_id()) AND created_by = ${ME}`,
      ],
      [
        'tenant',
        'admin_update',
        'UPDATE',
        `id = (SELECT organization.current_tenant_id()) AND ${can('organization.org.update')}`,
        `id = (SELECT organization.current_tenant_id())`,
      ],

      ['site', 'member_read', 'SELECT', `${T} AND ${MEMBER}`, null],
      ['site', 'create', 'INSERT', null, `${T} AND ${can('organization.site.create')}`],
      [
        'site',
        'update',
        'UPDATE',
        `${T} AND (${canAt('organization.site.update', 'id')} OR ${canAt('organization.site.change_status', 'id')})`,
        T,
      ],

      [
        'profile',
        'self_or_colleague_read',
        'SELECT',
        `id = ${ME} OR (${MEMBER} AND EXISTS (SELECT 1 FROM organization.member m WHERE m.tenant_id = (SELECT organization.current_tenant_id()) AND m.user_id = profile.id))`,
        null,
      ],
      ['profile', 'self_create', 'INSERT', null, `id = ${ME}`],
      ['profile', 'self_update', 'UPDATE', `id = ${ME}`, `id = ${ME}`],

      ['member', 'read', 'SELECT', `user_id = ${ME} OR (${T} AND ${MEMBER})`, null],
      [
        'member',
        'create',
        'INSERT',
        null,
        `${T} AND (${can('organization.member.invite')} OR (user_id = ${ME} AND (${BOOT} OR (SELECT organization.invited_to(NULL, NULL)))))`,
      ],
      [
        'member',
        'update',
        'UPDATE',
        `${T} AND (${can('organization.member.update')} OR ${can('organization.member.remove')} OR (user_id = ${ME} AND (SELECT organization.invited_to(NULL, NULL))))`,
        T,
      ],

      ['permission', 'catalog_read', 'SELECT', 'true', null],

      ['role', 'member_read', 'SELECT', `${T} AND (${MEMBER} OR ${BOOT})`, null],
      [
        'role',
        'create',
        'INSERT',
        null,
        `${T} AND (${can('organization.role.manage')} OR ${BOOT})`,
      ],
      ['role', 'update', 'UPDATE', `${T} AND ${can('organization.role.manage')}`, T],
      [
        'role',
        'delete',
        'DELETE',
        `${T} AND ${can('organization.role.manage')} AND NOT is_system`,
        null,
      ],

      ['role_permission', 'member_read', 'SELECT', `${T} AND (${MEMBER} OR ${BOOT})`, null],
      [
        'role_permission',
        'create',
        'INSERT',
        null,
        `${T} AND (${can('organization.role.manage')} OR ${BOOT})`,
      ],
      ['role_permission', 'delete', 'DELETE', `${T} AND ${can('organization.role.manage')}`, null],

      [
        'member_role',
        'read',
        'SELECT',
        `(${T} AND ${MEMBER}) OR organization.owns_member(member_id)`,
        null,
      ],
      [
        'member_role',
        'create',
        'INSERT',
        null,
        `${T} AND (${can('organization.role.assign')} OR ${BOOT} OR organization.invited_to(role_id, site_id))`,
      ],
      [
        'member_role',
        'delete',
        'DELETE',
        `${T} AND (${can('organization.role.assign')} OR ${can('organization.member.remove')})`,
        null,
      ],

      [
        'invitation',
        'read',
        'SELECT',
        `(${T} AND ${can('organization.member.read')}) OR email = (SELECT organization.current_user_email())`,
        null,
      ],
      ['invitation', 'create', 'INSERT', null, `${T} AND ${can('organization.member.invite')}`],
      ['invitation', 'admin_update', 'UPDATE', `${T} AND ${can('organization.member.invite')}`, T],
      [
        'invitation',
        'invitee_update',
        'UPDATE',
        `email = (SELECT organization.current_user_email())`,
        `email = (SELECT organization.current_user_email()) AND status IN ('accepted', 'declined')`,
      ],

      ['department', 'member_read', 'SELECT', `${T} AND ${MEMBER}`, null],
      [
        'department',
        'create',
        'INSERT',
        null,
        `${T} AND ${canAt('organization.department.create')}`,
      ],
      [
        'department',
        'update',
        'UPDATE',
        `${T} AND (${canAt('organization.department.update')} OR ${canAt('organization.department.change_status')})`,
        T,
      ],

      ['document', 'read', 'SELECT', `${T} AND ${canAt('organization.document.read')}`, null],
      ['document', 'create', 'INSERT', null, `${T} AND ${canAt('organization.document.upload')}`],
      [
        'document',
        'update',
        'UPDATE',
        `${T} AND (${canAt('organization.document.upload')} OR ${canAt('organization.document.archive')})`,
        T,
      ],

      ['document_version', 'read', 'SELECT', `${T} AND ${MEMBER}`, null],
      ['document_version', 'create', 'INSERT', null, `${T} AND ${MEMBER}`],
      ['document_version', 'update', 'UPDATE', `${T} AND ${MEMBER}`, T],

      ['notification', 'recipient_read', 'SELECT', `recipient_user_id = ${ME}`, null],
      ['notification', 'create', 'INSERT', null, T],
      [
        'notification',
        'recipient_update',
        'UPDATE',
        `recipient_user_id = ${ME}`,
        `recipient_user_id = ${ME}`,
      ],
    ];
    for (const [table, name, command, using, check] of policies) {
      await m.exec(
        // Quoted: some policy names ("create") are reserved words.
        `CREATE POLICY "${name}" ON organization.${table} FOR ${command} TO ${app}` +
          (using ? ` USING (${using})` : '') +
          (check ? ` WITH CHECK (${check})` : ''),
      );
    }
    // The system role keeps full access to tenant and site (relay, provisioning jobs)
    // through the system_access policies created in 0001_initial.

    // -- grants (least privilege) -----------------------------------------------------------
    // Document versions are written by the document commands only, under the same
    // permission checks as their document (the version row has no plant of its own).
    await m.exec(`REVOKE ALL ON ${ORG_TABLES.join(', ')} FROM ${app}`);
    await m.exec(`GRANT SELECT ON ${ORG_TABLES.join(', ')} TO ${app}`);
    await m.exec(`GRANT INSERT, UPDATE ON organization.tenant, organization.site, organization.profile,
      organization.member, organization.role, organization.invitation, organization.department,
      organization.document, organization.document_version TO ${app}`);
    await m.exec(
      `GRANT INSERT, DELETE ON organization.role_permission, organization.member_role TO ${app}`,
    );
    await m.exec(`GRANT DELETE ON organization.role TO ${app}`);
    await m.exec(`GRANT INSERT ON organization.notification TO ${app}`);
    await m.exec(`GRANT UPDATE (read_at) ON organization.notification TO ${app}`);
    await m.exec(`GRANT SELECT ON ALL TABLES IN SCHEMA organization TO ${system}`);
    // Operator jobs (deactivate users, suspend organizations, expire invitations).
    await m.exec(
      `GRANT UPDATE ON organization.tenant, organization.profile, organization.member, organization.invitation TO ${system}`,
    );
  },
};
