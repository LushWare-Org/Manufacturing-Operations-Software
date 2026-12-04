/** Every organization-service command, built once per app with its dependencies. */
import type { CommandDefinition } from '@mom/service-kit';
import { DEPARTMENT_COMMANDS } from './departments';
import { DOCUMENT_COMMANDS, documentCommands } from './documents';
import { MEMBER_COMMANDS } from './members';
import { CreateOrganization, organizationCommands, type CommandDeps } from './organizations';
import { ROLE_COMMANDS } from './roles';
import { SITE_COMMANDS } from './sites';

export function buildCommands(deps: CommandDeps) {
  return { ...organizationCommands(deps), ...documentCommands(deps) };
}

export type BuiltCommands = ReturnType<typeof buildCommands>;

export function allCommands(built: BuiltCommands): CommandDefinition[] {
  return [
    CreateOrganization,
    ...Object.values(built),
    ...SITE_COMMANDS,
    ...DEPARTMENT_COMMANDS,
    ...ROLE_COMMANDS,
    ...MEMBER_COMMANDS,
    ...DOCUMENT_COMMANDS,
  ] as CommandDefinition[];
}

export const COMMANDS = Symbol('organization.commands');
