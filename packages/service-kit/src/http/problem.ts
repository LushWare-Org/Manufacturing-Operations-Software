/** RFC 9457 Problem Details with stable machine-readable codes. */
import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Problem, ProblemViolation } from '@mom/contracts';
import { DomainError, toJson } from '@mom/kernel';
import { zodViolations } from '../commands/bus';

export const PROBLEM_JSON = 'application/problem+json';

export function problem(
  status: number,
  code: string,
  title: string,
  extra: {
    instance?: string;
    violations?: ProblemViolation[];
    details?: Record<string, unknown>;
  } = {},
): Problem {
  const body: Problem = {
    type: `https://errors.mom.dev/${code.toLowerCase().replace(/_/g, '-')}`,
    title,
    status,
    code,
  };
  if (extra.instance) body.instance = extra.instance;
  if (extra.violations?.length) body.violations = extra.violations;
  if (extra.details && Object.keys(extra.details).length) body.details = toJson(extra.details);
  return body;
}

const HTTP_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'AUTHENTICATION_REQUIRED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

export function toProblem(error: unknown, instance?: string): Problem {
  if (error instanceof DomainError) {
    return problem(error.status, error.code, error.message, {
      instance,
      violations: error.violations,
      details: error.details,
    });
  }
  if (error instanceof z.ZodError) {
    return problem(422, 'VALIDATION_FAILED', 'Request validation failed', {
      instance,
      violations: zodViolations(error),
    });
  }
  if (error instanceof HttpException) {
    const status = error.getStatus();
    return problem(status, HTTP_CODES[status] ?? 'HTTP_ERROR', error.message, { instance });
  }
  const statusCode = (error as { statusCode?: unknown })?.statusCode;
  if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
    // Fastify-level client errors (malformed JSON, wrong content type, ...).
    return problem(statusCode, HTTP_CODES[statusCode] ?? 'BAD_REQUEST', (error as Error).message, {
      instance,
    });
  }
  return problem(500, 'INTERNAL_ERROR', 'Internal server error', { instance });
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('ProblemFilter');

  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    const body = toProblem(error, request.url.split('?')[0]);
    if (body.status >= 500) this.logger.error(error instanceof Error ? error.stack : String(error));
    reply.status(body.status).header('content-type', PROBLEM_JSON);
    if (body.status === 401) reply.header('www-authenticate', 'Bearer');
    void reply.send(body);
  }
}
