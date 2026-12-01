/** Guards, parameter decorators and pipes shared by every service's controllers. */
import {
  SetMetadata,
  createParamDecorator,
  type CanActivate,
  type ExecutionContext,
  type PipeTransform,
} from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { type z } from 'zod';
import { AuthenticationRequired, PermissionDenied, ValidationFailed, isUuid } from '@mom/kernel';
import { zodViolations } from '../commands/bus';
import type { AuthProvider } from '../identity/auth';
import type { Principal } from '../identity/principal';

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

const PUBLIC = 'mom:public';
/** Skip authentication (health probes, OpenAPI). */
export const Public = () => SetMetadata(PUBLIC, true);

/** Authenticates every request except `@Public()` routes and attaches the principal. */
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthProvider,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    request.principal = await this.auth.authenticate(request.headers);
    return true;
  }
}

export const CurrentPrincipal = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): Principal => {
    const principal = ctx.switchToHttp().getRequest<FastifyRequest>().principal;
    if (!principal) throw new AuthenticationRequired('Not authenticated');
    return principal;
  },
);

export function requirePermission(principal: Principal, permission: string): void {
  if (!principal.hasPermission(permission)) {
    throw new PermissionDenied(`Missing permission ${permission}`, { details: { permission } });
  }
}

/** Validate/convert a body or query with a Zod schema (422 problem on failure). */
export class ZodPipe<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.output<S> {
    const parsed = this.schema.safeParse(value ?? {});
    if (!parsed.success) {
      throw new ValidationFailed('Request validation failed', {
        violations: zodViolations(parsed.error),
      });
    }
    return parsed.data;
  }
}

/** Path ids must be UUIDs (422 otherwise, never a database error). */
export class UuidPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!isUuid(value)) {
      throw new ValidationFailed('Invalid identifier', {
        violations: [{ field: 'id', message: 'Must be a UUID', code: 'INVALID_UUID' }],
      });
    }
    return value.toLowerCase();
  }
}
