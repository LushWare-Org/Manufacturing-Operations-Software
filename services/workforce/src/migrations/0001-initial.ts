/**
 * workforce-service schema (docs/DEV_SECTIONS/D-workforce-management.md §3).
 *
 * - Projections of plants, departments, members, work centers, workstations, machines and
 *   work orders (version-guarded copies fed by state topics / member events).
 * - Catalogs, the employee registry (plant memberships, private details, employment
 *   history, attendance identifiers), skills and certifications, requirements.
 * - Shifts, patterns, dated instances and rosters; working-time policies, calculated
 *   records and adjustments; availability periods; workstation and task assignments with
 *   labour logs; attendance integrations, devices, raw events, corrections and records.
 *
 * Composite keys carry (tenant_id, site_id): every plant-owned row of an employee points at
 * the employee's membership of that plant (employee_site), so nothing can reference another
 * organization, another plant or a plant the employee never belonged to. Exclusion
 * constraints stop overlapping rosters, shift assignments, unavailability and exclusive
 * assignments even under concurrency.
 */
import type { Migration } from '@mom/service-kit';

const S = 'workforce';

const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const CODE_CHECK = (table: string) =>
  `CONSTRAINT ck_${table}_code CHECK (code ~ '^[A-Z0-9][A-Z0-9._/-]*$')`;
const STATUS_CHECK = (table: string) =>
  `CONSTRAINT ck_${table}_status CHECK (status IN ('active', 'inactive'))`;

/** Restrictive plant policy for employees: visible through any of their plant memberships. */
const EMPLOYEE_SITE_PREDICATE = `(current_setting('app.site_ids', true) = '*'
  OR primary_site_id = ANY (COALESCE(NULLIF(NULLIF(current_setting('app.site_ids', true), ''), '*'), '{}')::uuid[])
  OR EXISTS (SELECT 1 FROM ${S}.employee_site es
              WHERE es.employee_id = employee.id
                AND es.site_id = ANY (COALESCE(NULLIF(NULLIF(current_setting('app.site_ids', true), ''), '*'), '{}')::uuid[])))`;
const EMPLOYEE_SITE_CHECK = `(current_setting('app.site_ids', true) = '*'
  OR primary_site_id = ANY (COALESCE(NULLIF(NULLIF(current_setting('app.site_ids', true), ''), '*'), '{}')::uuid[])
  OR EXISTS (SELECT 1 FROM ${S}.employee_site es
              WHERE es.employee_id = employee.id
                AND es.site_id = ANY (COALESCE(NULLIF(NULLIF(current_setting('app.site_ids', true), ''), '*'), '{}')::uuid[])))`;

export const initial: Migration = {
  id: '0001_initial',
  async up(m) {
    await m.ensureRoles();
    await m.createPlatformTables();
    await m.extendAuditRecord();
    await m.exec('CREATE EXTENSION IF NOT EXISTS btree_gist');
    await m.exec(`CREATE SCHEMA IF NOT EXISTS ${S}`);

    // -- projections -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.site_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        time_zone varchar(64) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_site_ref PRIMARY KEY (id),
        CONSTRAINT uq_site_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.department_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_department_ref PRIMARY KEY (id),
        CONSTRAINT uq_department_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.member_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        user_id uuid NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_member_ref PRIMARY KEY (id),
        CONSTRAINT uq_member_ref_tenant_user UNIQUE (tenant_id, user_id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.work_center_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_work_center_ref PRIMARY KEY (id),
        CONSTRAINT uq_work_center_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.workstation_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        work_center_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        status varchar(20) NOT NULL,
        availability varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_workstation_ref PRIMARY KEY (id),
        CONSTRAINT uq_workstation_ref_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_workstation_ref_tenant_site_id UNIQUE (tenant_id, site_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.machine_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        category_id uuid NOT NULL,
        lifecycle_status varchar(30) NOT NULL,
        workstations jsonb NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_ref PRIMARY KEY (id),
        CONSTRAINT uq_machine_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.work_order_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        order_id uuid NOT NULL,
        order_number varchar(40),
        operation_id uuid NOT NULL,
        work_order_number varchar(40) NOT NULL,
        work_center_id uuid NOT NULL,
        workstation_id uuid,
        status varchar(30) NOT NULL,
        planned_start_at timestamptz,
        planned_end_at timestamptz,
        actual_start_at timestamptz,
        actual_end_at timestamptz,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_work_order_ref PRIMARY KEY (id),
        CONSTRAINT uq_work_order_ref_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_work_order_ref_tenant_site_id UNIQUE (tenant_id, site_id, id)
      )`);
    await m.exec(
      `CREATE INDEX ix_work_order_ref_workstation ON ${S}.work_order_ref (workstation_id, status)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.number_sequence (
        tenant_id uuid NOT NULL,
        sequence_key varchar(60) NOT NULL,
        next_value bigint NOT NULL,
        CONSTRAINT pk_number_sequence PRIMARY KEY (tenant_id, sequence_key),
        CONSTRAINT ck_number_sequence_positive CHECK (next_value >= 1)
      )`);

    // -- catalogs ----------------------------------------------------------------------------
    for (const table of ['job_title', 'skill_category', 'proficiency_scale']) {
      await m.exec(`
        CREATE TABLE ${S}.${table} (
          id uuid NOT NULL,
          tenant_id uuid NOT NULL,
          code varchar(40) NOT NULL,
          name varchar(200) NOT NULL,
          description text,
          status varchar(20) NOT NULL,
          ${AUDIT},
          CONSTRAINT pk_${table} PRIMARY KEY (id),
          CONSTRAINT uq_${table}_code UNIQUE (tenant_id, code),
          CONSTRAINT uq_${table}_tenant_id_id UNIQUE (tenant_id, id),
          ${CODE_CHECK(table)},
          ${STATUS_CHECK(table)}
        )`);
    }
    await m.exec(`
      CREATE TABLE ${S}.employee_category (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        category_kind varchar(20) NOT NULL,
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_employee_category PRIMARY KEY (id),
        CONSTRAINT uq_employee_category_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_employee_category_tenant_id_id UNIQUE (tenant_id, id),
        ${CODE_CHECK('employee_category')},
        ${STATUS_CHECK('employee_category')},
        CONSTRAINT ck_employee_category_kind CHECK (category_kind IN ('operator', 'technician',
          'supervisor', 'manager', 'inspector', 'logistics', 'administrative', 'other'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.proficiency_level (
        tenant_id uuid NOT NULL,
        scale_id uuid NOT NULL,
        rank integer NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        CONSTRAINT pk_proficiency_level PRIMARY KEY (scale_id, rank),
        CONSTRAINT uq_proficiency_level_code UNIQUE (scale_id, code),
        CONSTRAINT fk_proficiency_level_scale FOREIGN KEY (tenant_id, scale_id)
          REFERENCES ${S}.proficiency_scale (tenant_id, id),
        CONSTRAINT ck_proficiency_level_rank CHECK (rank BETWEEN 1 AND 20)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.skill (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        skill_category_id uuid,
        proficiency_scale_id uuid NOT NULL,
        reassessment_months integer,
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_skill PRIMARY KEY (id),
        CONSTRAINT uq_skill_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_skill_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT fk_skill_category FOREIGN KEY (tenant_id, skill_category_id)
          REFERENCES ${S}.skill_category (tenant_id, id),
        CONSTRAINT fk_skill_scale FOREIGN KEY (tenant_id, proficiency_scale_id)
          REFERENCES ${S}.proficiency_scale (tenant_id, id),
        ${CODE_CHECK('skill')},
        ${STATUS_CHECK('skill')},
        CONSTRAINT ck_skill_reassessment CHECK (reassessment_months IS NULL OR reassessment_months > 0)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.certification_type (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        issuing_authority varchar(200),
        validity_months integer,
        renewal_warning_days integer NOT NULL,
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_certification_type PRIMARY KEY (id),
        CONSTRAINT uq_certification_type_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_certification_type_tenant_id_id UNIQUE (tenant_id, id),
        ${CODE_CHECK('certification_type')},
        ${STATUS_CHECK('certification_type')},
        CONSTRAINT ck_certification_type_validity CHECK (validity_months IS NULL OR validity_months > 0),
        CONSTRAINT ck_certification_type_warning CHECK (renewal_warning_days >= 0)
      )`);

    // -- employee registry -------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.employee (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        employee_number varchar(40) NOT NULL,
        first_name varchar(100) NOT NULL,
        last_name varchar(100) NOT NULL,
        preferred_name varchar(100),
        work_email varchar(320),
        work_phone varchar(40),
        employment_type varchar(20) NOT NULL,
        employment_status varchar(20) NOT NULL,
        job_title_id uuid,
        employee_category_id uuid,
        department_id uuid,
        primary_site_id uuid NOT NULL,
        reporting_manager_id uuid,
        employment_start_date date NOT NULL,
        employment_end_date date,
        user_id uuid,
        profile_photo_path varchar(500),
        notes text,
        ${AUDIT},
        CONSTRAINT pk_employee PRIMARY KEY (id),
        CONSTRAINT uq_employee_number UNIQUE (tenant_id, employee_number),
        CONSTRAINT uq_employee_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT fk_employee_job_title FOREIGN KEY (tenant_id, job_title_id)
          REFERENCES ${S}.job_title (tenant_id, id),
        CONSTRAINT fk_employee_category FOREIGN KEY (tenant_id, employee_category_id)
          REFERENCES ${S}.employee_category (tenant_id, id),
        CONSTRAINT fk_employee_department FOREIGN KEY (tenant_id, department_id)
          REFERENCES ${S}.department_ref (tenant_id, id),
        CONSTRAINT fk_employee_manager FOREIGN KEY (tenant_id, reporting_manager_id)
          REFERENCES ${S}.employee (tenant_id, id),
        CONSTRAINT ck_employee_manager_not_self CHECK (reporting_manager_id IS NULL OR reporting_manager_id <> id),
        CONSTRAINT ck_employee_type CHECK (employment_type IN ('full_time', 'part_time', 'temporary',
          'contractor', 'apprentice', 'seasonal', 'other')),
        CONSTRAINT ck_employee_status CHECK (employment_status IN ('onboarding', 'active', 'inactive',
          'terminated', 'archived')),
        CONSTRAINT ck_employee_dates CHECK (employment_end_date IS NULL
          OR employment_end_date >= employment_start_date),
        CONSTRAINT ck_employee_end_when_left CHECK (employment_status NOT IN ('terminated', 'archived')
          OR employment_end_date IS NOT NULL)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_employee_user ON ${S}.employee (tenant_id, user_id) WHERE user_id IS NOT NULL`,
    );
    await m.exec(`CREATE INDEX ix_employee_status ON ${S}.employee (tenant_id, employment_status)`);
    await m.exec(
      `CREATE INDEX ix_employee_name ON ${S}.employee (tenant_id, last_name, first_name)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.employee_site (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        status varchar(10) NOT NULL,
        start_date date NOT NULL,
        end_date date,
        created_at timestamptz NOT NULL,
        created_by uuid,
        ended_by uuid,
        CONSTRAINT pk_employee_site PRIMARY KEY (id),
        CONSTRAINT uq_employee_site UNIQUE (tenant_id, site_id, employee_id),
        CONSTRAINT fk_employee_site_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_employee_site_employee FOREIGN KEY (tenant_id, employee_id)
          REFERENCES ${S}.employee (tenant_id, id),
        CONSTRAINT ck_employee_site_status CHECK (status IN ('active', 'ended')),
        CONSTRAINT ck_employee_site_dates CHECK (end_date IS NULL OR end_date >= start_date),
        CONSTRAINT ck_employee_site_ended CHECK ((status = 'ended') = (end_date IS NOT NULL))
      )`);
    await m.exec(
      `CREATE INDEX ix_employee_site_employee ON ${S}.employee_site (employee_id, status)`,
    );
    // The primary plant must be one of the employee's plant memberships (checked at commit).
    await m.exec(`
      ALTER TABLE ${S}.employee ADD CONSTRAINT fk_employee_primary_site
        FOREIGN KEY (tenant_id, primary_site_id, id)
        REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id)
        DEFERRABLE INITIALLY DEFERRED`);

    await m.exec(`
      CREATE TABLE ${S}.employee_private (
        employee_id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        personal_email varchar(320),
        personal_phone varchar(40),
        address text,
        date_of_birth date,
        national_id_reference varchar(60),
        emergency_contact_name varchar(200),
        emergency_contact_phone varchar(40),
        emergency_contact_relationship varchar(60),
        version integer NOT NULL,
        updated_at timestamptz NOT NULL,
        updated_by uuid,
        CONSTRAINT pk_employee_private PRIMARY KEY (employee_id),
        CONSTRAINT fk_employee_private_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.employee_employment_event (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        event_type varchar(40) NOT NULL,
        effective_date date NOT NULL,
        details jsonb NOT NULL,
        reason text,
        recorded_by uuid,
        recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_employee_employment_event PRIMARY KEY (id),
        CONSTRAINT fk_employee_employment_event_employee FOREIGN KEY (tenant_id, employee_id)
          REFERENCES ${S}.employee (tenant_id, id),
        CONSTRAINT ck_employee_employment_event_type CHECK (event_type IN ('hired', 'activated',
          'deactivated', 'terminated', 'rehired', 'archived', 'job_title_changed', 'department_changed',
          'category_changed', 'employment_type_changed', 'manager_changed', 'site_added', 'site_ended',
          'primary_site_changed', 'user_linked', 'user_unlinked'))
      )`);
    await m.exec(
      `CREATE INDEX ix_employee_employment_event_employee ON ${S}.employee_employment_event (employee_id, effective_date)`,
    );

    // -- attendance integrations (identifiers reference them) -------------------------------
    await m.exec(`
      CREATE TABLE ${S}.attendance_integration (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        provider varchar(100),
        integration_type varchar(20) NOT NULL,
        configuration jsonb NOT NULL,
        key_hash varchar(64) NOT NULL,
        key_hint varchar(20) NOT NULL,
        status varchar(10) NOT NULL,
        last_used_at timestamptz,
        last_sync_at timestamptz,
        ${AUDIT},
        CONSTRAINT pk_attendance_integration PRIMARY KEY (id),
        CONSTRAINT uq_attendance_integration_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_attendance_integration_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_attendance_integration_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_attendance_integration_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES ${S}.site_ref (tenant_id, id),
        ${CODE_CHECK('attendance_integration')},
        CONSTRAINT ck_attendance_integration_type CHECK (integration_type IN ('rest_api', 'webhook',
          'file_import', 'device_gateway', 'hr_system')),
        CONSTRAINT ck_attendance_integration_status CHECK (status IN ('active', 'revoked'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.employee_identifier (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        identifier_type varchar(30) NOT NULL,
        value varchar(100) NOT NULL,
        integration_id uuid,
        status varchar(10) NOT NULL,
        valid_from timestamptz NOT NULL,
        revoked_at timestamptz,
        created_at timestamptz NOT NULL,
        created_by uuid,
        CONSTRAINT pk_employee_identifier PRIMARY KEY (id),
        CONSTRAINT fk_employee_identifier_employee FOREIGN KEY (tenant_id, employee_id)
          REFERENCES ${S}.employee (tenant_id, id),
        CONSTRAINT fk_employee_identifier_integration FOREIGN KEY (tenant_id, integration_id)
          REFERENCES ${S}.attendance_integration (tenant_id, id),
        CONSTRAINT ck_employee_identifier_type CHECK (identifier_type IN ('badge', 'rfid', 'nfc',
          'biometric_enrollment', 'device_user', 'external_hr', 'other')),
        CONSTRAINT ck_employee_identifier_status CHECK (status IN ('active', 'revoked')),
        CONSTRAINT ck_employee_identifier_revoked CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
      )`);
    await m.exec(`
      CREATE UNIQUE INDEX uq_employee_identifier_active ON ${S}.employee_identifier
        (tenant_id, identifier_type, value, COALESCE(integration_id, '00000000-0000-0000-0000-000000000000'::uuid))
        WHERE status = 'active'`);
    await m.exec(
      `CREATE INDEX ix_employee_identifier_employee ON ${S}.employee_identifier (employee_id)`,
    );

    // -- skills and certifications -----------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.employee_skill (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        skill_id uuid NOT NULL,
        level_rank integer NOT NULL,
        status varchar(10) NOT NULL,
        last_assessed_at timestamptz,
        last_result varchar(20),
        valid_until date,
        last_assessment_id uuid,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_employee_skill PRIMARY KEY (id),
        CONSTRAINT uq_employee_skill UNIQUE (employee_id, skill_id),
        CONSTRAINT fk_employee_skill_employee FOREIGN KEY (tenant_id, employee_id)
          REFERENCES ${S}.employee (tenant_id, id),
        CONSTRAINT fk_employee_skill_skill FOREIGN KEY (tenant_id, skill_id)
          REFERENCES ${S}.skill (tenant_id, id),
        CONSTRAINT ck_employee_skill_rank CHECK (level_rank BETWEEN 1 AND 20),
        CONSTRAINT ck_employee_skill_status CHECK (status IN ('active', 'lapsed', 'revoked'))
      )`);
    await m.exec(
      `CREATE INDEX ix_employee_skill_skill ON ${S}.employee_skill (skill_id, level_rank)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.employee_skill_assessment (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        skill_id uuid NOT NULL,
        level_rank integer NOT NULL,
        result varchar(20) NOT NULL,
        method varchar(30) NOT NULL,
        assessed_at timestamptz NOT NULL,
        assessor_user_id uuid,
        assessor_name varchar(200),
        valid_until date,
        training_reference varchar(200),
        notes text,
        recorded_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_employee_skill_assessment PRIMARY KEY (id),
        CONSTRAINT fk_employee_skill_assessment_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT fk_employee_skill_assessment_skill FOREIGN KEY (tenant_id, skill_id)
          REFERENCES ${S}.skill (tenant_id, id),
        CONSTRAINT ck_employee_skill_assessment_rank CHECK (level_rank BETWEEN 1 AND 20),
        CONSTRAINT ck_employee_skill_assessment_result CHECK (result IN ('passed', 'failed', 'provisional')),
        CONSTRAINT ck_employee_skill_assessment_method CHECK (method IN ('observation', 'practical_test',
          'written_test', 'training_completion', 'declaration', 'imported'))
      )`);
    await m.exec(
      `CREATE INDEX ix_employee_skill_assessment_employee ON ${S}.employee_skill_assessment (employee_id, skill_id, assessed_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.employee_certification (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        certification_type_id uuid NOT NULL,
        certificate_number varchar(100),
        issued_by varchar(200),
        issued_on date NOT NULL,
        expires_on date,
        verification_status varchar(10) NOT NULL,
        verified_by uuid,
        verified_at timestamptz,
        document_id uuid,
        status varchar(12) NOT NULL,
        renews_certification_id uuid,
        revoked_reason text,
        expiry_warned_at timestamptz,
        expired_notified_at timestamptz,
        notes text,
        ${AUDIT},
        CONSTRAINT pk_employee_certification PRIMARY KEY (id),
        CONSTRAINT uq_employee_certification_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT fk_employee_certification_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT fk_employee_certification_type FOREIGN KEY (tenant_id, certification_type_id)
          REFERENCES ${S}.certification_type (tenant_id, id),
        CONSTRAINT fk_employee_certification_renews FOREIGN KEY (tenant_id, renews_certification_id)
          REFERENCES ${S}.employee_certification (tenant_id, id),
        CONSTRAINT ck_employee_certification_dates CHECK (expires_on IS NULL OR expires_on >= issued_on),
        CONSTRAINT ck_employee_certification_verification CHECK (verification_status IN ('pending', 'verified', 'rejected')),
        CONSTRAINT ck_employee_certification_verified CHECK (verification_status = 'pending'
          OR (verified_by IS NOT NULL AND verified_at IS NOT NULL)),
        CONSTRAINT ck_employee_certification_status CHECK (status IN ('active', 'superseded', 'revoked')),
        CONSTRAINT ck_employee_certification_revoked CHECK (status <> 'revoked' OR revoked_reason IS NOT NULL)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_employee_certification_renews ON ${S}.employee_certification (renews_certification_id) WHERE renews_certification_id IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_employee_certification_employee ON ${S}.employee_certification (employee_id, certification_type_id, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_employee_certification_expiry ON ${S}.employee_certification (tenant_id, expires_on) WHERE status = 'active'`,
    );

    await m.exec(`
      CREATE TABLE ${S}.workforce_requirement (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid,
        target_type varchar(30) NOT NULL,
        target_id uuid NOT NULL,
        requirement_type varchar(20) NOT NULL,
        skill_id uuid,
        min_level_rank integer,
        certification_type_id uuid,
        assignment_role varchar(30),
        quantity integer,
        is_mandatory boolean NOT NULL,
        notes text,
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_workforce_requirement PRIMARY KEY (id),
        CONSTRAINT fk_workforce_requirement_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_workforce_requirement_skill FOREIGN KEY (tenant_id, skill_id)
          REFERENCES ${S}.skill (tenant_id, id),
        CONSTRAINT fk_workforce_requirement_certification FOREIGN KEY (tenant_id, certification_type_id)
          REFERENCES ${S}.certification_type (tenant_id, id),
        CONSTRAINT ck_workforce_requirement_target CHECK (target_type IN ('work_center', 'workstation',
          'machine', 'machine_category', 'production_operation', 'work_order')),
        CONSTRAINT ck_workforce_requirement_shape CHECK (
          (requirement_type = 'skill' AND skill_id IS NOT NULL AND min_level_rank BETWEEN 1 AND 20
            AND certification_type_id IS NULL AND quantity IS NULL)
          OR (requirement_type = 'certification' AND certification_type_id IS NOT NULL
            AND skill_id IS NULL AND min_level_rank IS NULL AND quantity IS NULL)
          OR (requirement_type = 'headcount' AND assignment_role IS NOT NULL AND quantity >= 1
            AND skill_id IS NULL AND certification_type_id IS NULL AND min_level_rank IS NULL)),
        ${STATUS_CHECK('workforce_requirement')}
      )`);
    await m.exec(
      `CREATE INDEX ix_workforce_requirement_target ON ${S}.workforce_requirement (tenant_id, target_type, target_id) WHERE status = 'active'`,
    );
    await m.exec(`
      CREATE UNIQUE INDEX uq_workforce_requirement_active ON ${S}.workforce_requirement
        (target_id, requirement_type, COALESCE(skill_id, certification_type_id, '00000000-0000-0000-0000-000000000000'::uuid),
         COALESCE(assignment_role, ''))
        WHERE status = 'active'`);

    // -- shifts ------------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.shift (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        start_time time NOT NULL,
        end_time time NOT NULL,
        crosses_midnight boolean NOT NULL,
        duration_minutes integer NOT NULL,
        department_id uuid,
        color varchar(7),
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_shift PRIMARY KEY (id),
        CONSTRAINT uq_shift_code UNIQUE (tenant_id, site_id, code),
        CONSTRAINT uq_shift_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_shift_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_shift_department FOREIGN KEY (tenant_id, department_id)
          REFERENCES ${S}.department_ref (tenant_id, id),
        ${CODE_CHECK('shift')},
        ${STATUS_CHECK('shift')},
        CONSTRAINT ck_shift_midnight CHECK (crosses_midnight = (end_time <= start_time)),
        CONSTRAINT ck_shift_duration CHECK (duration_minutes BETWEEN 1 AND 1440
          AND duration_minutes = ((EXTRACT(EPOCH FROM (end_time - start_time))::integer / 60) + 1440) % 1440
            + CASE WHEN end_time = start_time THEN 1440 ELSE 0 END)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.shift_break (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        shift_id uuid NOT NULL,
        name varchar(100) NOT NULL,
        start_offset_minutes integer NOT NULL,
        duration_minutes integer NOT NULL,
        is_paid boolean NOT NULL,
        sequence integer NOT NULL,
        CONSTRAINT pk_shift_break PRIMARY KEY (id),
        CONSTRAINT uq_shift_break_sequence UNIQUE (shift_id, sequence),
        CONSTRAINT fk_shift_break_shift FOREIGN KEY (tenant_id, site_id, shift_id)
          REFERENCES ${S}.shift (tenant_id, site_id, id),
        CONSTRAINT ck_shift_break_values CHECK (start_offset_minutes >= 0 AND duration_minutes > 0)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.shift_pattern (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        cycle_length_days integer NOT NULL,
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_shift_pattern PRIMARY KEY (id),
        CONSTRAINT uq_shift_pattern_code UNIQUE (tenant_id, site_id, code),
        CONSTRAINT uq_shift_pattern_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_shift_pattern_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        ${CODE_CHECK('shift_pattern')},
        ${STATUS_CHECK('shift_pattern')},
        CONSTRAINT ck_shift_pattern_cycle CHECK (cycle_length_days BETWEEN 1 AND 56)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.shift_pattern_day (
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        pattern_id uuid NOT NULL,
        day_number integer NOT NULL,
        shift_id uuid,
        CONSTRAINT pk_shift_pattern_day PRIMARY KEY (pattern_id, day_number),
        CONSTRAINT fk_shift_pattern_day_pattern FOREIGN KEY (tenant_id, site_id, pattern_id)
          REFERENCES ${S}.shift_pattern (tenant_id, site_id, id),
        CONSTRAINT fk_shift_pattern_day_shift FOREIGN KEY (tenant_id, site_id, shift_id)
          REFERENCES ${S}.shift (tenant_id, site_id, id),
        CONSTRAINT ck_shift_pattern_day_number CHECK (day_number BETWEEN 1 AND 56)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.shift_instance (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        shift_id uuid NOT NULL,
        work_date date NOT NULL,
        starts_at timestamptz NOT NULL,
        ends_at timestamptz NOT NULL,
        time_zone varchar(64) NOT NULL,
        planned_minutes integer NOT NULL,
        paid_break_minutes integer NOT NULL,
        unpaid_break_minutes integer NOT NULL,
        breaks jsonb NOT NULL,
        status varchar(10) NOT NULL,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_shift_instance PRIMARY KEY (id),
        CONSTRAINT uq_shift_instance_day UNIQUE (shift_id, work_date),
        CONSTRAINT uq_shift_instance_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_shift_instance_shift FOREIGN KEY (tenant_id, site_id, shift_id)
          REFERENCES ${S}.shift (tenant_id, site_id, id),
        CONSTRAINT ck_shift_instance_times CHECK (ends_at > starts_at),
        CONSTRAINT ck_shift_instance_minutes CHECK (planned_minutes >= 0 AND paid_break_minutes >= 0
          AND unpaid_break_minutes >= 0),
        CONSTRAINT ck_shift_instance_status CHECK (status IN ('scheduled', 'cancelled'))
      )`);
    await m.exec(
      `CREATE INDEX ix_shift_instance_site_date ON ${S}.shift_instance (tenant_id, site_id, work_date)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.employee_shift_assignment (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        assignment_type varchar(10) NOT NULL,
        shift_id uuid,
        shift_pattern_id uuid,
        pattern_anchor_date date,
        effective_from date NOT NULL,
        effective_to date,
        status varchar(10) NOT NULL,
        reason text,
        ${AUDIT},
        CONSTRAINT pk_employee_shift_assignment PRIMARY KEY (id),
        CONSTRAINT uq_employee_shift_assignment_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_employee_shift_assignment_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT fk_employee_shift_assignment_shift FOREIGN KEY (tenant_id, site_id, shift_id)
          REFERENCES ${S}.shift (tenant_id, site_id, id),
        CONSTRAINT fk_employee_shift_assignment_pattern FOREIGN KEY (tenant_id, site_id, shift_pattern_id)
          REFERENCES ${S}.shift_pattern (tenant_id, site_id, id),
        CONSTRAINT ck_employee_shift_assignment_type CHECK (assignment_type IN ('regular', 'temporary')),
        CONSTRAINT ck_employee_shift_assignment_target CHECK ((shift_id IS NULL) <> (shift_pattern_id IS NULL)),
        CONSTRAINT ck_employee_shift_assignment_anchor CHECK (shift_pattern_id IS NULL OR pattern_anchor_date IS NOT NULL),
        CONSTRAINT ck_employee_shift_assignment_dates CHECK (effective_to IS NULL OR effective_to >= effective_from),
        CONSTRAINT ck_employee_shift_assignment_status CHECK (status IN ('active', 'cancelled')),
        CONSTRAINT ex_employee_shift_assignment_regular EXCLUDE USING gist
          (employee_id WITH =, daterange(effective_from, effective_to, '[]') WITH &&)
          WHERE (status = 'active' AND assignment_type = 'regular'),
        CONSTRAINT ex_employee_shift_assignment_temporary EXCLUDE USING gist
          (employee_id WITH =, daterange(effective_from, effective_to, '[]') WITH &&)
          WHERE (status = 'active' AND assignment_type = 'temporary')
      )`);
    await m.exec(`
      CREATE TABLE ${S}.roster_entry (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        shift_instance_id uuid NOT NULL,
        work_date date NOT NULL,
        starts_at timestamptz NOT NULL,
        ends_at timestamptz NOT NULL,
        source_assignment_id uuid,
        status varchar(10) NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_roster_entry PRIMARY KEY (id),
        CONSTRAINT uq_roster_entry_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_roster_entry_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT fk_roster_entry_instance FOREIGN KEY (tenant_id, site_id, shift_instance_id)
          REFERENCES ${S}.shift_instance (tenant_id, site_id, id),
        CONSTRAINT fk_roster_entry_assignment FOREIGN KEY (tenant_id, site_id, source_assignment_id)
          REFERENCES ${S}.employee_shift_assignment (tenant_id, site_id, id),
        CONSTRAINT ck_roster_entry_times CHECK (ends_at > starts_at),
        CONSTRAINT ck_roster_entry_status CHECK (status IN ('scheduled', 'cancelled')),
        CONSTRAINT ex_roster_entry_overlap EXCLUDE USING gist
          (employee_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE (status = 'scheduled')
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_roster_entry_scheduled ON ${S}.roster_entry (employee_id, shift_instance_id) WHERE status = 'scheduled'`,
    );
    await m.exec(
      `CREATE INDEX ix_roster_entry_site_date ON ${S}.roster_entry (tenant_id, site_id, work_date)`,
    );
    await m.exec(
      `CREATE INDEX ix_roster_entry_employee ON ${S}.roster_entry (employee_id, starts_at)`,
    );

    // -- working time ------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.working_time_policy (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        overtime_basis varchar(10) NOT NULL,
        daily_regular_minutes integer NOT NULL,
        weekly_regular_minutes integer,
        night_start time NOT NULL,
        night_end time NOT NULL,
        late_grace_minutes integer NOT NULL,
        early_leave_grace_minutes integer NOT NULL,
        clock_in_window_minutes integer NOT NULL,
        clock_out_window_minutes integer NOT NULL,
        missing_clock_out_after_minutes integer NOT NULL,
        rounding_minutes integer NOT NULL,
        self_clock_allowed boolean NOT NULL,
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_working_time_policy PRIMARY KEY (id),
        CONSTRAINT uq_working_time_policy_code UNIQUE (tenant_id, code),
        CONSTRAINT fk_working_time_policy_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES ${S}.site_ref (tenant_id, id),
        ${CODE_CHECK('working_time_policy')},
        ${STATUS_CHECK('working_time_policy')},
        CONSTRAINT ck_working_time_policy_basis CHECK (overtime_basis IN ('none', 'shift', 'daily')),
        CONSTRAINT ck_working_time_policy_minutes CHECK (daily_regular_minutes BETWEEN 0 AND 1440
          AND (weekly_regular_minutes IS NULL OR weekly_regular_minutes BETWEEN 0 AND 10080)
          AND late_grace_minutes >= 0 AND early_leave_grace_minutes >= 0
          AND clock_in_window_minutes >= 0 AND clock_out_window_minutes >= 0
          AND missing_clock_out_after_minutes >= 0 AND rounding_minutes BETWEEN 0 AND 30)
      )`);
    await m.exec(`
      CREATE UNIQUE INDEX uq_working_time_policy_active ON ${S}.working_time_policy
        (tenant_id, COALESCE(site_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE status = 'active'`);

    // -- attendance --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.attendance_device (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        integration_id uuid,
        device_code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        device_type varchar(30) NOT NULL,
        manufacturer varchar(100),
        model varchar(100),
        serial_number varchar(100),
        location_description varchar(200),
        status varchar(10) NOT NULL,
        last_seen_at timestamptz,
        ${AUDIT},
        CONSTRAINT pk_attendance_device PRIMARY KEY (id),
        CONSTRAINT uq_attendance_device_code UNIQUE (tenant_id, device_code),
        CONSTRAINT uq_attendance_device_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_attendance_device_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_attendance_device_integration FOREIGN KEY (tenant_id, site_id, integration_id)
          REFERENCES ${S}.attendance_integration (tenant_id, site_id, id),
        ${CODE_CHECK('attendance_device').replace('(code', '(device_code')},
        CONSTRAINT ck_attendance_device_type CHECK (device_type IN ('biometric_fingerprint',
          'facial_recognition', 'rfid_reader', 'nfc_reader', 'access_control', 'terminal', 'mobile', 'other')),
        CONSTRAINT ck_attendance_device_status CHECK (status IN ('active', 'inactive', 'retired'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.attendance_event (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid,
        integration_id uuid,
        device_id uuid,
        event_type varchar(20) NOT NULL,
        occurred_at timestamptz NOT NULL,
        received_at timestamptz NOT NULL,
        identifier_type varchar(30),
        identifier_value varchar(100),
        external_event_id varchar(200),
        source_type varchar(20) NOT NULL,
        match_status varchar(10) NOT NULL,
        validation_status varchar(20) NOT NULL,
        validation_note text,
        recorded_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_attendance_event PRIMARY KEY (id),
        CONSTRAINT uq_attendance_event_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_attendance_event_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_attendance_event_employee FOREIGN KEY (tenant_id, employee_id)
          REFERENCES ${S}.employee (tenant_id, id),
        CONSTRAINT fk_attendance_event_integration FOREIGN KEY (tenant_id, site_id, integration_id)
          REFERENCES ${S}.attendance_integration (tenant_id, site_id, id),
        CONSTRAINT fk_attendance_event_device FOREIGN KEY (tenant_id, site_id, device_id)
          REFERENCES ${S}.attendance_device (tenant_id, site_id, id),
        CONSTRAINT ck_attendance_event_type CHECK (event_type IN ('clock_in', 'clock_out', 'break_start', 'break_end')),
        CONSTRAINT ck_attendance_event_source CHECK (source_type IN ('device', 'integration', 'manual',
          'self_service', 'correction', 'import')),
        CONSTRAINT ck_attendance_event_match CHECK (match_status IN ('matched', 'unmatched')
          AND (match_status = 'matched') = (employee_id IS NOT NULL)),
        CONSTRAINT ck_attendance_event_validation CHECK (validation_status IN ('valid', 'duplicate', 'invalid_time'))
      )`);
    await m.exec(`
      CREATE UNIQUE INDEX uq_attendance_event_external ON ${S}.attendance_event
        (tenant_id, integration_id, external_event_id) WHERE external_event_id IS NOT NULL`);
    await m.exec(
      `CREATE INDEX ix_attendance_event_employee ON ${S}.attendance_event (employee_id, occurred_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_attendance_event_site ON ${S}.attendance_event (tenant_id, site_id, occurred_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.attendance_correction (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        correction_type varchar(20) NOT NULL,
        event_id uuid,
        new_event_id uuid,
        reason text NOT NULL,
        corrected_by uuid NOT NULL,
        corrected_at timestamptz NOT NULL,
        CONSTRAINT pk_attendance_correction PRIMARY KEY (id),
        CONSTRAINT fk_attendance_correction_event FOREIGN KEY (tenant_id, site_id, event_id)
          REFERENCES ${S}.attendance_event (tenant_id, site_id, id),
        CONSTRAINT fk_attendance_correction_new_event FOREIGN KEY (tenant_id, site_id, new_event_id)
          REFERENCES ${S}.attendance_event (tenant_id, site_id, id),
        CONSTRAINT fk_attendance_correction_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT ck_attendance_correction_type CHECK (
          (correction_type = 'add_event' AND new_event_id IS NOT NULL AND event_id IS NULL)
          OR (correction_type = 'void_event' AND event_id IS NOT NULL AND new_event_id IS NULL)
          OR (correction_type = 'match_event' AND event_id IS NOT NULL AND new_event_id IS NOT NULL))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_attendance_correction_void ON ${S}.attendance_correction (event_id) WHERE correction_type IN ('void_event', 'match_event')`,
    );
    await m.exec(`
      CREATE TABLE ${S}.attendance_record (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        roster_entry_id uuid,
        shift_instance_id uuid,
        work_date date NOT NULL,
        scheduled_start_at timestamptz,
        scheduled_end_at timestamptz,
        clock_in_at timestamptz,
        clock_out_at timestamptz,
        clock_in_event_id uuid,
        clock_out_event_id uuid,
        status varchar(20) NOT NULL,
        late_minutes integer NOT NULL,
        early_departure_minutes integer NOT NULL,
        attended_minutes integer NOT NULL,
        break_minutes integer NOT NULL,
        exceptions text[] NOT NULL,
        event_count integer NOT NULL,
        is_corrected boolean NOT NULL,
        reconciled_at timestamptz NOT NULL,
        version integer NOT NULL,
        CONSTRAINT pk_attendance_record PRIMARY KEY (id),
        CONSTRAINT uq_attendance_record_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_attendance_record_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT fk_attendance_record_roster FOREIGN KEY (tenant_id, site_id, roster_entry_id)
          REFERENCES ${S}.roster_entry (tenant_id, site_id, id),
        CONSTRAINT fk_attendance_record_instance FOREIGN KEY (tenant_id, site_id, shift_instance_id)
          REFERENCES ${S}.shift_instance (tenant_id, site_id, id),
        CONSTRAINT ck_attendance_record_status CHECK (status IN ('present', 'late', 'incomplete',
          'absent', 'on_leave', 'unscheduled', 'pending')),
        CONSTRAINT ck_attendance_record_minutes CHECK (late_minutes >= 0 AND early_departure_minutes >= 0
          AND attended_minutes >= 0 AND break_minutes >= 0 AND event_count >= 0),
        CONSTRAINT ck_attendance_record_clock CHECK (clock_out_at IS NULL OR clock_in_at IS NULL
          OR clock_out_at >= clock_in_at)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_attendance_record_roster ON ${S}.attendance_record (roster_entry_id) WHERE roster_entry_id IS NOT NULL`,
    );
    await m.exec(
      `CREATE UNIQUE INDEX uq_attendance_record_unscheduled ON ${S}.attendance_record (employee_id, work_date) WHERE roster_entry_id IS NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_attendance_record_site_date ON ${S}.attendance_record (tenant_id, site_id, work_date)`,
    );
    await m.exec(
      `CREATE INDEX ix_attendance_record_employee ON ${S}.attendance_record (employee_id, work_date)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.attendance_sync_log (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        integration_id uuid NOT NULL,
        started_at timestamptz NOT NULL,
        finished_at timestamptz NOT NULL,
        received integer NOT NULL,
        accepted integer NOT NULL,
        duplicates integer NOT NULL,
        invalid integer NOT NULL,
        unmatched integer NOT NULL,
        status varchar(10) NOT NULL,
        error text,
        CONSTRAINT pk_attendance_sync_log PRIMARY KEY (id),
        CONSTRAINT fk_attendance_sync_log_integration FOREIGN KEY (tenant_id, site_id, integration_id)
          REFERENCES ${S}.attendance_integration (tenant_id, site_id, id),
        CONSTRAINT ck_attendance_sync_log_status CHECK (status IN ('completed', 'partial', 'failed'))
      )`);
    await m.exec(
      `CREATE INDEX ix_attendance_sync_log_integration ON ${S}.attendance_sync_log (integration_id, started_at)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.working_time_record (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        attendance_record_id uuid NOT NULL,
        work_date date NOT NULL,
        scheduled_minutes integer NOT NULL,
        attended_minutes integer NOT NULL,
        paid_break_minutes integer NOT NULL,
        unpaid_break_minutes integer NOT NULL,
        worked_minutes integer NOT NULL,
        regular_minutes integer NOT NULL,
        overtime_minutes integer NOT NULL,
        night_minutes integer NOT NULL,
        adjustment_minutes integer NOT NULL,
        status varchar(10) NOT NULL,
        approved_by uuid,
        approved_at timestamptz,
        calculated_at timestamptz NOT NULL,
        calculation_version integer NOT NULL,
        policy_id uuid,
        CONSTRAINT pk_working_time_record PRIMARY KEY (id),
        CONSTRAINT uq_working_time_record_attendance UNIQUE (attendance_record_id),
        CONSTRAINT uq_working_time_record_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_working_time_record_attendance FOREIGN KEY (tenant_id, site_id, attendance_record_id)
          REFERENCES ${S}.attendance_record (tenant_id, site_id, id),
        CONSTRAINT fk_working_time_record_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT ck_working_time_record_minutes CHECK (scheduled_minutes >= 0 AND attended_minutes >= 0
          AND paid_break_minutes >= 0 AND unpaid_break_minutes >= 0 AND worked_minutes >= 0
          AND regular_minutes >= 0 AND overtime_minutes >= 0 AND night_minutes >= 0
          AND worked_minutes = regular_minutes + overtime_minutes AND night_minutes <= worked_minutes),
        CONSTRAINT ck_working_time_record_status CHECK (status IN ('open', 'approved')),
        CONSTRAINT ck_working_time_record_approved CHECK ((status = 'approved') = (approved_at IS NOT NULL))
      )`);
    await m.exec(
      `CREATE INDEX ix_working_time_record_employee ON ${S}.working_time_record (employee_id, work_date)`,
    );
    await m.exec(
      `CREATE INDEX ix_working_time_record_site ON ${S}.working_time_record (tenant_id, site_id, work_date)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.working_time_adjustment (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        working_time_record_id uuid NOT NULL,
        category varchar(20) NOT NULL,
        minutes integer NOT NULL,
        reason text NOT NULL,
        status varchar(10) NOT NULL,
        requested_by uuid NOT NULL,
        requested_at timestamptz NOT NULL,
        decided_by uuid,
        decided_at timestamptz,
        decision_note text,
        CONSTRAINT pk_working_time_adjustment PRIMARY KEY (id),
        CONSTRAINT fk_working_time_adjustment_record FOREIGN KEY (tenant_id, site_id, working_time_record_id)
          REFERENCES ${S}.working_time_record (tenant_id, site_id, id),
        CONSTRAINT fk_working_time_adjustment_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT ck_working_time_adjustment_category CHECK (category IN ('regular', 'overtime', 'night', 'unpaid_break')),
        CONSTRAINT ck_working_time_adjustment_minutes CHECK (minutes <> 0 AND minutes BETWEEN -1440 AND 1440),
        CONSTRAINT ck_working_time_adjustment_status CHECK (status IN ('requested', 'approved', 'rejected')),
        CONSTRAINT ck_working_time_adjustment_decided CHECK ((status = 'requested') = (decided_at IS NULL)),
        CONSTRAINT ck_working_time_adjustment_four_eyes CHECK (decided_by IS NULL OR decided_by <> requested_by)
      )`);
    await m.exec(
      `CREATE INDEX ix_working_time_adjustment_record ON ${S}.working_time_adjustment (working_time_record_id)`,
    );

    // -- availability ------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.employee_availability_period (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        availability_type varchar(30) NOT NULL,
        start_at timestamptz NOT NULL,
        end_at timestamptz NOT NULL,
        is_planned boolean NOT NULL,
        reason text,
        source_type varchar(20) NOT NULL,
        source_reference varchar(200),
        approval_status varchar(10) NOT NULL,
        decided_by uuid,
        decided_at timestamptz,
        ${AUDIT},
        CONSTRAINT pk_employee_availability_period PRIMARY KEY (id),
        CONSTRAINT fk_employee_availability_period_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT ck_employee_availability_period_type CHECK (availability_type IN ('leave', 'absence',
          'training', 'temporarily_unavailable', 'restricted', 'other')),
        CONSTRAINT ck_employee_availability_period_times CHECK (end_at > start_at),
        CONSTRAINT ck_employee_availability_period_source CHECK (source_type IN ('manual', 'hr_integration',
          'attendance', 'system')),
        CONSTRAINT ck_employee_availability_period_approval CHECK (approval_status IN ('requested',
          'approved', 'rejected', 'cancelled')),
        CONSTRAINT ex_employee_availability_period_overlap EXCLUDE USING gist
          (employee_id WITH =, tstzrange(start_at, end_at) WITH &&)
          WHERE (approval_status = 'approved' AND availability_type <> 'restricted')
      )`);
    await m.exec(
      `CREATE INDEX ix_employee_availability_period_employee ON ${S}.employee_availability_period (employee_id, start_at)`,
    );

    // -- workstation and task assignments ----------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.employee_workstation_assignment (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        workstation_id uuid NOT NULL,
        work_center_id uuid,
        assignment_type varchar(10) NOT NULL,
        start_at timestamptz NOT NULL,
        end_at timestamptz,
        status varchar(10) NOT NULL,
        qualification_status varchar(20) NOT NULL,
        qualification jsonb,
        override_reason text,
        reason text,
        assigned_by uuid,
        ended_by uuid,
        ended_at timestamptz,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_employee_workstation_assignment PRIMARY KEY (id),
        CONSTRAINT fk_employee_workstation_assignment_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT fk_employee_workstation_assignment_workstation FOREIGN KEY (tenant_id, site_id, workstation_id)
          REFERENCES ${S}.workstation_ref (tenant_id, site_id, id),
        CONSTRAINT ck_employee_workstation_assignment_type CHECK (assignment_type IN ('default', 'scheduled', 'training')),
        CONSTRAINT ck_employee_workstation_assignment_status CHECK (status IN ('active', 'ended', 'cancelled')),
        CONSTRAINT ck_employee_workstation_assignment_times CHECK (end_at IS NULL OR end_at > start_at),
        CONSTRAINT ck_employee_workstation_assignment_qualification CHECK (qualification_status IN
          ('qualified', 'overridden', 'not_required')
          AND (qualification_status <> 'overridden' OR override_reason IS NOT NULL)),
        CONSTRAINT ex_employee_workstation_assignment_overlap EXCLUDE USING gist
          (employee_id WITH =, tstzrange(start_at, end_at) WITH &&)
          WHERE (status = 'active' AND assignment_type <> 'default')
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_employee_workstation_assignment_default ON ${S}.employee_workstation_assignment (employee_id) WHERE status = 'active' AND assignment_type = 'default'`,
    );
    await m.exec(
      `CREATE INDEX ix_employee_workstation_assignment_workstation ON ${S}.employee_workstation_assignment (workstation_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.employee_task_assignment (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        task_source varchar(20) NOT NULL,
        work_order_id uuid,
        production_order_id uuid,
        operation_id uuid,
        workstation_id uuid,
        external_reference varchar(200),
        assignment_role varchar(30) NOT NULL,
        responsibility varchar(500),
        is_exclusive boolean NOT NULL,
        planned_start_at timestamptz NOT NULL,
        planned_end_at timestamptz NOT NULL,
        actual_start_at timestamptz,
        actual_end_at timestamptz,
        worked_minutes integer NOT NULL,
        status varchar(20) NOT NULL,
        qualification_status varchar(20) NOT NULL,
        qualification jsonb,
        override_reason text,
        replaces_assignment_id uuid,
        cancel_reason text,
        assigned_by uuid,
        ${AUDIT},
        CONSTRAINT pk_employee_task_assignment PRIMARY KEY (id),
        CONSTRAINT uq_employee_task_assignment_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_employee_task_assignment_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT fk_employee_task_assignment_work_order FOREIGN KEY (tenant_id, site_id, work_order_id)
          REFERENCES ${S}.work_order_ref (tenant_id, site_id, id),
        CONSTRAINT fk_employee_task_assignment_workstation FOREIGN KEY (tenant_id, site_id, workstation_id)
          REFERENCES ${S}.workstation_ref (tenant_id, site_id, id),
        CONSTRAINT fk_employee_task_assignment_replaces FOREIGN KEY (tenant_id, site_id, replaces_assignment_id)
          REFERENCES ${S}.employee_task_assignment (tenant_id, site_id, id),
        CONSTRAINT ck_employee_task_assignment_source CHECK (
          (task_source = 'production' AND work_order_id IS NOT NULL)
          OR (task_source IN ('maintenance', 'other') AND work_order_id IS NULL AND external_reference IS NOT NULL)),
        CONSTRAINT ck_employee_task_assignment_role CHECK (assignment_role IN ('operator', 'setup_technician',
          'supervisor', 'inspector', 'technician', 'assistant', 'trainee', 'other')),
        CONSTRAINT ck_employee_task_assignment_times CHECK (planned_end_at > planned_start_at),
        CONSTRAINT ck_employee_task_assignment_actual CHECK (actual_end_at IS NULL OR actual_start_at IS NULL
          OR actual_end_at >= actual_start_at),
        CONSTRAINT ck_employee_task_assignment_status CHECK (status IN ('planned', 'in_progress', 'paused',
          'completed', 'cancelled')),
        CONSTRAINT ck_employee_task_assignment_worked CHECK (worked_minutes >= 0),
        CONSTRAINT ck_employee_task_assignment_qualification CHECK (qualification_status IN
          ('qualified', 'overridden', 'not_required')
          AND (qualification_status <> 'overridden' OR override_reason IS NOT NULL)),
        CONSTRAINT ck_employee_task_assignment_cancel CHECK (status <> 'cancelled' OR cancel_reason IS NOT NULL),
        CONSTRAINT ex_employee_task_assignment_overlap EXCLUDE USING gist
          (employee_id WITH =, tstzrange(planned_start_at, planned_end_at) WITH &&)
          WHERE (is_exclusive AND status IN ('planned', 'in_progress', 'paused'))
      )`);
    await m.exec(`
      CREATE UNIQUE INDEX uq_employee_task_assignment_open ON ${S}.employee_task_assignment
        (employee_id, work_order_id, assignment_role)
        WHERE work_order_id IS NOT NULL AND status IN ('planned', 'in_progress', 'paused')`);
    await m.exec(
      `CREATE INDEX ix_employee_task_assignment_work_order ON ${S}.employee_task_assignment (work_order_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_employee_task_assignment_employee ON ${S}.employee_task_assignment (employee_id, planned_start_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.task_time_log (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        task_assignment_id uuid NOT NULL,
        started_at timestamptz NOT NULL,
        ended_at timestamptz,
        minutes integer NOT NULL,
        source varchar(20) NOT NULL,
        created_at timestamptz NOT NULL,
        ended_by uuid,
        CONSTRAINT pk_task_time_log PRIMARY KEY (id),
        CONSTRAINT fk_task_time_log_assignment FOREIGN KEY (tenant_id, site_id, task_assignment_id)
          REFERENCES ${S}.employee_task_assignment (tenant_id, site_id, id),
        CONSTRAINT fk_task_time_log_employee FOREIGN KEY (tenant_id, site_id, employee_id)
          REFERENCES ${S}.employee_site (tenant_id, site_id, employee_id),
        CONSTRAINT ck_task_time_log_times CHECK (ended_at IS NULL OR ended_at >= started_at),
        CONSTRAINT ck_task_time_log_minutes CHECK (minutes >= 0),
        CONSTRAINT ck_task_time_log_source CHECK (source IN ('user', 'supervisor', 'production_event', 'system')),
        CONSTRAINT ex_task_time_log_overlap EXCLUDE USING gist
          (employee_id WITH =, tstzrange(started_at, ended_at) WITH &&)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_task_time_log_running ON ${S}.task_time_log (employee_id) WHERE ended_at IS NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_task_time_log_assignment ON ${S}.task_time_log (task_assignment_id)`,
    );

    // -- security ----------------------------------------------------------------------------
    const projections = [
      'site_ref',
      'department_ref',
      'member_ref',
      'work_center_ref',
      'workstation_ref',
      'machine_ref',
      'work_order_ref',
    ];
    const catalogs = [
      'job_title',
      'employee_category',
      'skill_category',
      'proficiency_scale',
      'proficiency_level',
      'skill',
      'certification_type',
    ];
    const orgTables = [
      'number_sequence',
      'employee',
      'employee_employment_event',
      'employee_identifier',
      'employee_skill',
      'workforce_requirement',
      'working_time_policy',
    ];
    const plantTables = [
      'employee_site',
      'employee_private',
      'employee_skill_assessment',
      'employee_certification',
      'shift',
      'shift_break',
      'shift_pattern',
      'shift_pattern_day',
      'shift_instance',
      'employee_shift_assignment',
      'roster_entry',
      'attendance_integration',
      'attendance_device',
      'attendance_event',
      'attendance_correction',
      'attendance_record',
      'attendance_sync_log',
      'working_time_record',
      'working_time_adjustment',
      'employee_availability_period',
      'employee_workstation_assignment',
      'employee_task_assignment',
      'task_time_log',
    ];
    for (const table of [...projections, ...catalogs, ...orgTables, ...plantTables]) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    for (const table of plantTables) await m.enableSiteRls(`${S}.${table}`);
    await m.exec(
      `CREATE POLICY employee_site_scope ON ${S}.employee AS RESTRICTIVE TO ${m.appRole}
         USING ${EMPLOYEE_SITE_PREDICATE} WITH CHECK ${EMPLOYEE_SITE_CHECK}`,
    );

    const q = (tables: string[]) => tables.map((t) => `${S}.${t}`);
    await m.grantServiceRoles({
      schemas: [S],
      mutable: q([
        ...projections,
        ...catalogs.filter((t) => t !== 'proficiency_level'),
        'number_sequence',
        'employee',
        'employee_private',
        'employee_skill',
        'workforce_requirement',
        'shift',
        'shift_pattern',
        'shift_instance',
        'employee_shift_assignment',
        'roster_entry',
        'working_time_policy',
        'working_time_record',
        'attendance_integration',
        'attendance_device',
        'attendance_record',
        'employee_availability_period',
        'employee_workstation_assignment',
        'employee_task_assignment',
      ]),
      appendOnly: q([
        'proficiency_level',
        'shift_break',
        'shift_pattern_day',
        'employee_site',
        'employee_employment_event',
        'employee_identifier',
        'employee_skill_assessment',
        'employee_certification',
        'attendance_event',
        'attendance_correction',
        'attendance_sync_log',
        'working_time_adjustment',
        'task_time_log',
      ]),
    });
    const app = m.appRole;
    // Column-level UPDATE: closing rows, decisions and bookkeeping only.
    const columnGrants: [string, string][] = [
      ['employee_site', 'status, end_date, ended_by'],
      ['employee_identifier', 'status, revoked_at'],
      [
        'employee_certification',
        'verification_status, verified_by, verified_at, document_id, status, revoked_reason, expiry_warned_at, expired_notified_at, notes, version, updated_at, updated_by',
      ],
      ['working_time_adjustment', 'status, decided_by, decided_at, decision_note'],
      ['task_time_log', 'ended_at, minutes, ended_by'],
    ];
    for (const [table, columns] of columnGrants) {
      await m.exec(`GRANT UPDATE (${columns}) ON ${S}.${table} TO ${app}`);
    }
    // Template rows replaced as a set (instances keep their own snapshot).
    await m.exec(
      `GRANT DELETE ON ${q(['shift_break', 'shift_pattern_day', 'proficiency_level']).join(', ')} TO ${app}`,
    );
  },
};
