/**
 * Error catalog.
 *
 * Every error carries a stable, machine-readable `code`. The API maps these to
 * RFC 9457 Problem Details. Integrations and future agents branch on `code`,
 * never on message text, so codes are part of the public contract.
 */

export interface Violation {
  field: string;
  message: string;
  code: string;
}

export interface DomainErrorOptions {
  code?: string;
  violations?: Violation[];
  details?: Record<string, unknown>;
}

export class DomainError extends Error {
  static readonly code: string = 'DOMAIN_ERROR';
  static readonly status: number = 422;

  readonly code: string;
  readonly status: number;
  readonly violations: Violation[];
  readonly details: Record<string, unknown>;

  constructor(message: string, options: DomainErrorOptions = {}) {
    super(message);
    const ctor = new.target as typeof DomainError;
    this.name = ctor.name;
    this.code = options.code ?? ctor.code;
    this.status = ctor.status;
    this.violations = options.violations ?? [];
    this.details = options.details ?? {};
  }
}

export class ValidationFailed extends DomainError {
  static override readonly code = 'VALIDATION_FAILED';
  static override readonly status = 422;
}

export class NotFound extends DomainError {
  static override readonly code = 'NOT_FOUND';
  static override readonly status = 404;
}

export class Conflict extends DomainError {
  static override readonly code: string = 'CONFLICT';
  static override readonly status = 409;
}

export class VersionConflict extends Conflict {
  static override readonly code = 'VERSION_CONFLICT';
}

export class InvalidStateTransition extends Conflict {
  static override readonly code = 'INVALID_STATE_TRANSITION';
}

export class AuthenticationRequired extends DomainError {
  static override readonly code = 'AUTHENTICATION_REQUIRED';
  static override readonly status = 401;
}

export class PermissionDenied extends DomainError {
  static override readonly code = 'PERMISSION_DENIED';
  static override readonly status = 403;
}

/** Same Idempotency-Key sent with a different request body. */
export class IdempotencyKeyReused extends DomainError {
  static override readonly code = 'IDEMPOTENCY_KEY_REUSED';
  static override readonly status = 422;
}

/** A versioned mutation was sent without If-Match (or a command without Idempotency-Key). */
export class PreconditionRequired extends DomainError {
  static override readonly code = 'PRECONDITION_REQUIRED';
  static override readonly status = 428;
}

/** Accumulates violations so validation reports all problems at once. */
export class ErrorCollector {
  readonly violations: Violation[] = [];

  add(field: string, message: string, code = 'INVALID'): void {
    this.violations.push({ field, message, code });
  }

  throwIfAny(message = 'Validation failed'): void {
    if (this.violations.length > 0) {
      throw new ValidationFailed(message, { violations: [...this.violations] });
    }
  }
}
