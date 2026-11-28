import 'server-only';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';

export function errorResponse(
  status: 400 | 401 | 403 | 404 | 409 | 503,
  requestId: string = randomUUID(),
): NextResponse {
  const errors = {
    400: { code: 'BAD_REQUEST', message: 'Request input is invalid.' },
    401: { code: 'UNAUTHORIZED', message: 'Authentication is required.' },
    403: { code: 'FORBIDDEN', message: 'Access is not permitted.' },
    404: { code: 'NOT_FOUND', message: 'The requested resource was not found.' },
    409: { code: 'CONFLICT', message: 'The command conflicts with current state.' },
    503: { code: 'SERVICE_UNAVAILABLE', message: 'Service is temporarily unavailable.' },
  };
  return NextResponse.json({ ...errors[status], requestId }, { status, headers: {
    'Cache-Control': 'no-store', 'x-request-id': requestId, 'Referrer-Policy': 'no-referrer',
  } });
}
