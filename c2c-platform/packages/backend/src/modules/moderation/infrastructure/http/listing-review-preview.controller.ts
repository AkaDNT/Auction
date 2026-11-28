import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  NotFoundException,
  Param,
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
  InvalidListingReviewPreviewInputError,
  ListingReviewPreviewForbiddenError,
  ListingReviewPreviewNotFoundError,
  ListingReviewPreviewUnavailableError,
} from '../../application/listing-review-preview';
import { ReadListingReviewPreview } from '../../application/read-listing-review-preview';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
const ALLOWED_FIELDS = new Set(['credential', 'csrfToken', 'origin', 'version']);

@Controller('internal/moderation/listings')
@UseGuards(LocalServiceGuard)
@UseFilters(SafeHttpErrorFilter)
export class ListingReviewPreviewController {
  constructor(
    private readonly sessions: ReadAuthenticatedSession,
    private readonly preview: ReadListingReviewPreview,
  ) {}

  @Post(':listingId/preview/read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async readPreview(@Param('listingId') listingId: string, @Body() body: unknown) {
    const input = this.parseInput(listingId, body);
    try {
      const session = await this.sessions.execute(input.credential);
      if (session.sessionKind !== 'PRIVILEGED' || !session.permissions.includes('listing.review')) {
        throw new ListingReviewPreviewForbiddenError();
      }
      return await this.preview.execute(input);
    } catch (error) {
      if (error instanceof InvalidListingReviewPreviewInputError) throw new BadRequestException();
      if (error instanceof InvalidSessionError || error instanceof InvalidIdentityTokenError) {
        throw new UnauthorizedException();
      }
      if (error instanceof InvalidSessionCsrfError || error instanceof ListingReviewPreviewForbiddenError) {
        throw new ForbiddenException();
      }
      if (error instanceof ListingReviewPreviewNotFoundError) throw new NotFoundException();
      if (error instanceof IdentityProviderUnavailableError || error instanceof SessionRefreshInProgressError ||
          error instanceof ListingReviewPreviewUnavailableError) {
        throw new ServiceUnavailableException(undefined, { cause: error });
      }
      throw error;
    }
  }

  private parseInput(listingId: string, body: unknown) {
    if (!UUID.test(listingId) || !body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException();
    }
    const record = body as Record<string, unknown>;
    if (Object.keys(record).length !== ALLOWED_FIELDS.size ||
        Object.keys(record).some(key => !ALLOWED_FIELDS.has(key)) ||
        typeof record.credential !== 'string' || !CREDENTIAL.test(record.credential) ||
        typeof record.csrfToken !== 'string' || !CREDENTIAL.test(record.csrfToken) ||
        typeof record.origin !== 'string' || record.origin.length > 2048 ||
        typeof record.version !== 'string') {
      throw new BadRequestException();
    }
    return {
      credential: record.credential,
      csrfToken: record.csrfToken,
      origin: record.origin,
      listingId,
      version: record.version,
    };
  }
}
