import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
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
  InvalidListingReviewDecisionInputError,
  ListingReviewDecisionConflictError,
  ListingReviewDecisionForbiddenError,
} from '../../application/listing-review-decision';
import { DecideListingReview } from '../../application/decide-listing-review';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
const FIELDS = new Set(['credential', 'csrfToken', 'origin', 'idempotencyKey', 'command']);

@Controller('internal/moderation/listings')
@UseGuards(LocalServiceGuard)
@UseFilters(SafeHttpErrorFilter)
export class ListingReviewDecisionController {
  constructor(
    private readonly sessions: ReadAuthenticatedSession,
    private readonly decideReview: DecideListingReview,
  ) {}

  @Post(':listingId/review')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async decide(@Param('listingId') listingId: string, @Body() body: unknown) {
    const input = this.parseInput(listingId, body);
    try {
      const session = await this.sessions.execute(input.credential);
      if (session.sessionKind !== 'PRIVILEGED' || !session.permissions.includes('listing.review')) {
        throw new ListingReviewDecisionForbiddenError();
      }
      return await this.decideReview.execute(input);
    } catch (error) {
      if (error instanceof InvalidListingReviewDecisionInputError) throw new BadRequestException();
      if (error instanceof InvalidSessionError || error instanceof InvalidIdentityTokenError) {
        throw new UnauthorizedException();
      }
      if (error instanceof InvalidSessionCsrfError || error instanceof ListingReviewDecisionForbiddenError) {
        throw new ForbiddenException();
      }
      if (error instanceof ListingReviewDecisionConflictError) throw new ConflictException();
      if (error instanceof IdentityProviderUnavailableError || error instanceof SessionRefreshInProgressError) {
        throw new ServiceUnavailableException(undefined, { cause: error });
      }
      throw error;
    }
  }

  private parseInput(listingId: string, body: unknown) {
    if (!UUID.test(listingId) || !body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException();
    }
    const value = body as Record<string, unknown>;
    if (Object.keys(value).length !== FIELDS.size ||
        Object.keys(value).some(key => !FIELDS.has(key)) ||
        typeof value.credential !== 'string' || !CREDENTIAL.test(value.credential) ||
        typeof value.csrfToken !== 'string' || !CREDENTIAL.test(value.csrfToken) ||
        typeof value.origin !== 'string' || value.origin.length > 2048 ||
        typeof value.idempotencyKey !== 'string' || !UUID.test(value.idempotencyKey) ||
        !Object.hasOwn(value, 'command')) {
      throw new BadRequestException();
    }
    return {
      credential: value.credential,
      csrfToken: value.csrfToken,
      origin: value.origin,
      idempotencyKey: value.idempotencyKey,
      listingId,
      command: value.command,
    };
  }
}
