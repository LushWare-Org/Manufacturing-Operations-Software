import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { DocumentsController } from './api/documents.controller';
import { AUTH_ADMIN, FILES, type FilesConfig } from './api/files';
import { MeController } from './api/me.controller';
import {
  DepartmentsController,
  OrganizationsController,
  SitesController,
} from './api/organization.controller';
import {
  InvitationsController,
  MembersController,
  PermissionsController,
  RolesController,
} from './api/people.controller';
import { allCommands, buildCommands, COMMANDS } from './application/index';
import { MembershipAccessResolver } from './infrastructure/access';
import {
  noAuthAdmin,
  SupabaseAuthAdmin,
  SupabaseStorage,
  UnconfiguredStorage,
  type AuthAdmin,
  type FileStorage,
} from './infrastructure/storage';

export interface OrganizationAppOptions extends Partial<Omit<ServiceAppOptions, 'settings'>> {
  /** Tests inject InMemoryStorage; otherwise Supabase Storage when configured. */
  storage?: FileStorage;
  authAdmin?: AuthAdmin;
}

/** Supabase Storage and Auth admin need the service-role key: server-side only. */
function storageFromSettings(settings: ServiceSettings): FileStorage {
  return settings.supabaseUrl && settings.supabaseServiceRoleKey
    ? new SupabaseStorage(settings.supabaseUrl, settings.supabaseServiceRoleKey)
    : new UnconfiguredStorage();
}

function authAdminFromSettings(settings: ServiceSettings): AuthAdmin {
  return settings.authMode === 'supabase' && settings.supabaseUrl && settings.supabaseServiceRoleKey
    ? new SupabaseAuthAdmin(settings.supabaseUrl, settings.supabaseServiceRoleKey)
    : noAuthAdmin;
}

export function createOrganizationApp(
  settings: ServiceSettings,
  options: OrganizationAppOptions = {},
) {
  const { storage, authAdmin, providers, ...overrides } = options;
  const files: FilesConfig = {
    storage: storage ?? storageFromSettings(settings),
    buckets: { documents: settings.storageDocumentsBucket, images: settings.storageImagesBucket },
    publicWebUrl: settings.publicWebUrl,
  };
  const built = buildCommands(files);
  return createServiceApp({
    settings,
    title: 'organization-service',
    slug: 'organization',
    permissionPrefix: 'organization',
    controllers: [
      MeController,
      OrganizationsController,
      SitesController,
      DepartmentsController,
      MembersController,
      InvitationsController,
      RolesController,
      PermissionsController,
      DocumentsController,
    ],
    commands: allCommands(built),
    // The organization service is the source of truth for memberships.
    accessResolver: (db) => new MembershipAccessResolver(db),
    providers: [
      { provide: FILES, useValue: files },
      { provide: AUTH_ADMIN, useValue: authAdmin ?? authAdminFromSettings(settings) },
      { provide: COMMANDS, useValue: built },
      ...(providers ?? []),
    ],
    ...overrides,
  });
}
