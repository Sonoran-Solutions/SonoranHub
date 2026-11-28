import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

export class ResourceError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409 | 502 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function parseRequest<T>(
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: readonly { message: string }[] } };
  },
  value: unknown,
  code: 'invalid_body' | 'invalid_query' | 'invalid_id',
): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ResourceError(400, code, result.error.issues[0]?.message ?? 'Invalid request');
  }
  if (containsUnsupportedText(result.data)) {
    throw new ResourceError(400, code, 'Text contains an invalid character');
  }
  return result.data;
}

export function containsUnsupportedText(value: unknown): boolean {
  if (typeof value === 'string') {
    for (const character of value) {
      const code = character.codePointAt(0)!;
      if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) return true;
    }
    return false;
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.values(value).some(containsUnsupportedText)
  );
}

export function sendResourceError(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (error instanceof ResourceError) {
    return reply
      .code(error.statusCode)
      .send({ error: { code: error.code, message: error.message } });
  }
  if (error.statusCode && error.statusCode < 500) {
    return reply.send(error);
  }
  request.log.error({ err: error }, 'Project or ticket request failed');
  return reply.code(503).send({
    error: { code: 'projects_unavailable', message: 'Project data is unavailable' },
  });
}
