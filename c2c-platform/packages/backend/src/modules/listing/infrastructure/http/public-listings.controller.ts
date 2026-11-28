import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Query,
  Res,
  ServiceUnavailableException,
  UseFilters,
} from '@nestjs/common';

import { SafeHttpErrorFilter } from '../../../../infrastructure/http/safe-http-error.filter';
import {
  PublicListingNotFoundError,
  PublicListingReadClosedError,
  PublicListingReadUnavailableError,
  ReadPublicListingDetail,
  ReadPublicListingCollection,
} from '../../application/public-listing-read';
import { encodePublicListingCursor, parsePublicListingQuery } from './parse-public-listing-query';

type HeaderWriter = {
  setHeader(name: string, value: string): void;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('/api/v1/listings')
@UseFilters(SafeHttpErrorFilter)
export class PublicListingsController {
  constructor(
    @Inject(ReadPublicListingDetail) private readonly readDetail: ReadPublicListingDetail,
    @Inject(ReadPublicListingCollection) private readonly readCollection: ReadPublicListingCollection,
  ) {}

  @Get()
  async getCollection(
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) response: HeaderWriter,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const parsed = parsePublicListingQuery(query);
      const page = await this.readCollection.execute(parsed);
      const lastItem = page.items.at(-1);
      const nextCursor = page.hasMore && lastItem
        ? encodePublicListingCursor({
          version: 1,
          filters: parsed.filters,
          after: { publishedAt: lastItem.publishedAt, publicationId: lastItem.publicationId },
        })
        : null;
      return { items: page.items, nextCursor };
    } catch (error) {
      if (error instanceof PublicListingReadClosedError || error instanceof PublicListingReadUnavailableError) {
        throw new ServiceUnavailableException(undefined, { cause: error });
      }
      throw error;
    }
  }

  @Get(':publicationId')
  async getDetail(
    @Param('publicationId') publicationId: string,
    @Res({ passthrough: true }) response: HeaderWriter,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    if (!uuidPattern.test(publicationId)) throw new BadRequestException();

    try {
      return await this.readDetail.execute(publicationId);
    } catch (error) {
      if (error instanceof PublicListingNotFoundError) throw new NotFoundException();
      if (error instanceof PublicListingReadClosedError || error instanceof PublicListingReadUnavailableError) {
        throw new ServiceUnavailableException(undefined, { cause: error });
      }
      throw error;
    }
  }
}
