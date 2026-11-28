import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { SafeHttpErrorFilter } from '../../../../infrastructure/http/safe-http-error.filter';
import { IdentityProviderUnavailableError, InvalidIdentityTokenError } from '../../../identity/application/errors/identity-verification.errors';
import { InvalidSessionError, SessionRefreshInProgressError } from '../../../identity/application/errors/session.errors';
import { InvalidSessionCsrfError } from '../../../identity/application/errors/session-csrf.errors';
import { ReadAuthenticatedSession } from '../../../identity/infrastructure/cognito/read-authenticated-session';
import { LocalServiceGuard } from '../../../identity/infrastructure/local-service.guard';
import {
  InvalidListingReviewQueueQueryError,
  ListingReviewForbiddenError,
} from '../../application/listing-review-queue';
import { ReadListingReviewQueue } from '../../application/read-listing-review-queue';

const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
const ALLOWED_FIELDS = new Set(['credential', 'csrfToken', 'origin', 'limit', 'cursor']);

@Controller('internal/moderation/listings')
@UseGuards(LocalServiceGuard)
@UseFilters(SafeHttpErrorFilter)
export class ListingReviewQueueController {
  constructor(
    private readonly sessions: ReadAuthenticatedSession,
    private readonly queue: ReadListingReviewQueue,
  ) {}

  @Post('queue/read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async readQueue(@Body() body: unknown) {
    const input = this.parseBody(body);
    try {
      const session = await this.sessions.execute(input.credential);
      if (session.sessionKind !== 'PRIVILEGED' || !session.permissions.includes('listing.review')) {
        throw new ListingReviewForbiddenError();
      }
      return await this.queue.execute(input);
    } catch (error) {
      if (error instanceof InvalidListingReviewQueueQueryError) throw new BadRequestException();
      if (error instanceof InvalidSessionError || error instanceof InvalidIdentityTokenError) {
        throw new UnauthorizedException();
      }
      if (error instanceof InvalidSessionCsrfError || error instanceof ListingReviewForbiddenError) {
        throw new ForbiddenException();
      }
      if (error instanceof IdentityProviderUnavailableError || error instanceof SessionRefreshInProgressError) {
        throw new ServiceUnavailableException(undefined, { cause: error });
      }
      throw error;
    }
  }

  private parseBody(body: unknown): {
    credential: string;
    csrfToken: string;
    origin: string;
    limit?: unknown;
    cursor?: unknown;
  } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException();
    const record = body as Record<string, unknown>;
    if (Object.keys(record).some(key => !ALLOWED_FIELDS.has(key)) ||
        typeof record.credential !== 'string' || !CREDENTIAL.test(record.credential) ||
        typeof record.csrfToken !== 'string' || !CREDENTIAL.test(record.csrfToken) ||
        typeof record.origin !== 'string' || record.origin.length > 2048 ||
        (Object.hasOwn(record, 'limit') && typeof record.limit !== 'number') ||
        (Object.hasOwn(record, 'cursor') && typeof record.cursor !== 'string')) {
      throw new BadRequestException();
    }
    return {
      credential: record.credential,
      csrfToken: record.csrfToken,
      origin: record.origin,
      ...(Object.hasOwn(record, 'limit') ? { limit: record.limit } : {}),
      ...(Object.hasOwn(record, 'cursor') ? { cursor: record.cursor } : {}),
    };
  }
}
