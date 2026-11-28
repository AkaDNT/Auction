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
  UnauthorizedException,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { SafeHttpErrorFilter } from '../../../../infrastructure/http/safe-http-error.filter';
import { InvalidSessionError } from '../../../identity/application/errors/session.errors';
import { InvalidSessionCsrfError } from '../../../identity/application/errors/session-csrf.errors';
import { LocalServiceGuard } from '../../../identity/infrastructure/local-service.guard';
import {
  InvalidListingReviewHistoryInputError,
  ListingReviewHistoryNotFoundError,
  type ReadListingReviewHistoryInput,
} from '../../application/listing-review-history';
import { ReadListingReviewHistory } from '../../application/read-listing-review-history';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
const ALLOWED_FIELDS = new Set(['credential', 'csrfToken', 'origin']);

@Controller('internal/moderation/listings')
@UseGuards(LocalServiceGuard)
@UseFilters(SafeHttpErrorFilter)
export class ListingReviewHistoryController {
  constructor(private readonly history: ReadListingReviewHistory) {}

  @Post(':listingId/own-history/read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async readOwnHistory(@Param('listingId') listingId: string, @Body() body: unknown) {
    const input = this.parseInput(listingId, body);
    try {
      return await this.history.execute(input);
    } catch (error) {
      if (error instanceof InvalidListingReviewHistoryInputError) throw new BadRequestException();
      if (error instanceof InvalidSessionError) throw new UnauthorizedException();
      if (error instanceof InvalidSessionCsrfError) throw new ForbiddenException();
      if (error instanceof ListingReviewHistoryNotFoundError) throw new NotFoundException();
      throw error;
    }
  }

  private parseInput(listingId: string, body: unknown): ReadListingReviewHistoryInput {
    if (!UUID.test(listingId) || !body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException();
    }
    const record = body as Record<string, unknown>;
    if (Object.keys(record).length !== ALLOWED_FIELDS.size ||
        Object.keys(record).some(key => !ALLOWED_FIELDS.has(key)) ||
        typeof record.credential !== 'string' || !CREDENTIAL.test(record.credential) ||
        typeof record.csrfToken !== 'string' || !CREDENTIAL.test(record.csrfToken) ||
        typeof record.origin !== 'string' || record.origin.length > 2048) {
      throw new BadRequestException();
    }
    return { credential: record.credential, csrfToken: record.csrfToken,
      origin: record.origin, listingId };
  }
}
