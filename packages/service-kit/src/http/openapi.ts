/** OpenAPI documentation from the same Zod schemas that validate requests. */
import { ApiBody, ApiOkResponse, ApiResponse } from '@nestjs/swagger';
import { applyDecorators } from '@nestjs/common';
import { z } from 'zod';
import { Problem } from '@mom/contracts';

type SchemaObject = Record<string, unknown>;

export function openApiSchema(schema: z.ZodType, io: 'input' | 'output' = 'output'): SchemaObject {
  const json = z.toJSONSchema(schema, { io, unrepresentable: 'any' }) as SchemaObject;
  delete json.$schema;
  return json;
}

/** Document a command endpoint: request body, success body and problem responses. */
export function ApiCommand(options: { body?: z.ZodType; response: z.ZodType; status?: number }) {
  const decorators: (MethodDecorator & ClassDecorator)[] = [
    ApiResponse({
      status: options.status ?? 200,
      schema: openApiSchema(options.response) as never,
    }),
    ApiResponse({
      status: 422,
      description: 'Validation or business-rule violation',
      schema: openApiSchema(Problem) as never,
    }),
    ApiResponse({
      status: 409,
      description: 'Conflict (duplicate, version, invalid transition)',
      schema: openApiSchema(Problem) as never,
    }),
    ApiResponse({
      status: 428,
      description: 'Idempotency-Key or If-Match missing',
      schema: openApiSchema(Problem) as never,
    }),
  ];
  if (options.body) {
    decorators.push(
      ApiBody({
        schema: openApiSchema(options.body, 'input') as never,
        required: true,
      }) as MethodDecorator & ClassDecorator,
    );
  }
  return applyDecorators(...decorators);
}

export function ApiResult(response: z.ZodType) {
  return ApiOkResponse({ schema: openApiSchema(response) as never });
}
