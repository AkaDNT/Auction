import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Header, HttpCode,
  NotFoundException, Param, Post, Put, ServiceUnavailableException, UnauthorizedException, UseFilters, UseGuards } from '@nestjs/common';
import { SafeHttpErrorFilter } from '../../../../infrastructure/http/safe-http-error.filter';
import { ReadAuthenticatedSession } from '../../../identity/infrastructure/cognito/read-authenticated-session';
import { IdentityProviderUnavailableError, InvalidIdentityTokenError } from '../../../identity/application/errors/identity-verification.errors';
import { InvalidSessionError, SessionRefreshInProgressError } from '../../../identity/application/errors/session.errors';
import { InvalidSessionCsrfError } from '../../../identity/application/errors/session-csrf.errors';
import { LocalServiceGuard } from '../../../identity/infrastructure/local-service.guard';
import { CommandConflictError } from '../../../integration/infrastructure/database/command-journal';
import { InvalidSellerInputError } from '../../application/parse-seller-commands';
import { InvalidListingInputError } from '../../../listing/application/parse-listing-command';
import { SellerCommandForbiddenError } from '../../application/seller-command.errors';
import { ReadOwnSellerProfile } from '../database/read-own-seller-profile';
import { ReviewSellerProfile } from '../database/review-seller-profile';
import { SubmitSellerProfile } from '../database/submit-seller-profile';
import { CreateListingDraft } from '../../../listing/application/create-listing-draft';
import { ListOwnListings } from '../../../listing/application/list-own-listings';
import { ListingCommandConflictError, ListingSessionUnavailableError } from '../../../listing/application/listing-command.errors';
import { ListingNotFoundError } from '../../../listing/application/listing-command.errors';
import { ListingUploadUnavailableError } from '../../../listing/application/listing-command.errors';
import { EditListingDraft } from '../../../listing/application/edit-listing-draft';
import { SetListingMedia } from '../../../listing/application/set-listing-media';
import { ReserveListingUpload } from '../../../listing/application/reserve-listing-upload';
import { ReadOwnListingMedia } from '../../../listing/application/read-own-listing-media';
import { ReadOwnListingUploadStatuses } from '../../../listing/application/read-own-listing-upload-statuses';
import { CancelListingUpload } from '../../../listing/application/cancel-listing-upload';
import { SubmitListingForReview } from '../../../listing/application/submit-listing-for-review';

type CommandEnvelope = { credential:string;csrfToken:string;origin:string;idempotencyKey:string;command:unknown };
const CREDENTIAL=/^[A-Za-z0-9_-]{43}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('internal/seller')
@UseGuards(LocalServiceGuard)
@UseFilters(SafeHttpErrorFilter)
export class InternalSellerController {
  constructor(private readonly sessions:ReadAuthenticatedSession,private readonly reader:ReadOwnSellerProfile,
    private readonly submitter:SubmitSellerProfile,private readonly reviewer:ReviewSellerProfile,
    private readonly createListing:CreateListingDraft,private readonly listListings:ListOwnListings,
    private readonly editListing:EditListingDraft,private readonly setListingMedia:SetListingMedia,
    private readonly reserveUpload:ReserveListingUpload,private readonly readListingMedia:ReadOwnListingMedia,
    private readonly readListingUploadStatuses:ReadOwnListingUploadStatuses,
    private readonly cancelListingUpload:CancelListingUpload,
    private readonly submitListing:SubmitListingForReview) {}

  @Post('profile/read')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async read(@Body() body:unknown) {
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||
      !('credential' in body)||typeof body.credential!=='string'||!CREDENTIAL.test(body.credential)) throw new BadRequestException();
    try { const session=await this.sessions.execute(body.credential); return await this.reader.execute(session.userId); }
    catch(error){this.rethrow(error);}
  }

  @Post('profile/submit')
  @Header('Cache-Control','no-store')
  async submit(@Body() body:unknown) {
    const input=this.envelope(body);
    try {
      await this.sessions.execute(input.credential);
      return await this.submitter.execute(input.credential,input.origin,input.csrfToken,input.idempotencyKey,input.command);
    } catch(error){this.rethrow(error);}
  }

  @Post('profiles/:sellerId/review')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async review(@Param('sellerId') sellerId:string,@Body() body:unknown) {
    if(!UUID.test(sellerId)) throw new BadRequestException();
    const input=this.envelope(body);
    try {
      await this.sessions.execute(input.credential);
      return await this.reviewer.execute(input.credential,input.origin,input.csrfToken,input.idempotencyKey,sellerId,input.command);
    } catch(error){this.rethrow(error);}
  }

  @Post('listings/read')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async readListings(@Body() body:unknown) {
    if(!body||typeof body!=='object'||Array.isArray(body)||
      Object.keys(body).some(key=>!['credential','limit','cursor'].includes(key))||
      !('credential' in body)||typeof body.credential!=='string'||!CREDENTIAL.test(body.credential)) throw new BadRequestException();
    const input=body as {credential:string;limit?:unknown;cursor?:unknown};
    try {
      const session=await this.sessions.execute(input.credential);
      return await this.listListings.execute(session.userId,input.limit,input.cursor);
    } catch(error){this.rethrow(error);}
  }

  @Post('listings/create')
  @Header('Cache-Control','no-store')
  async createListingDraft(@Body() body:unknown) {
    const input=this.envelope(body);
    try {
      await this.sessions.execute(input.credential);
      return await this.createListing.execute(input.credential,input.origin,input.csrfToken,input.idempotencyKey,input.command);
    } catch(error){this.rethrow(error);}
  }

  @Post('listings/:listingId/edit')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async editListingDraft(@Param('listingId') listingId:string,@Body() body:unknown) {
    if(!UUID.test(listingId)) throw new BadRequestException();
    const input=this.envelope(body);
    try {
      await this.sessions.execute(input.credential);
      return await this.editListing.execute(input.credential,input.origin,input.csrfToken,
        input.idempotencyKey,listingId,input.command);
    } catch(error){this.rethrow(error);}
  }

  @Post('listings/:listingId/submit')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async submitListingForReview(@Param('listingId') listingId:string,@Body() body:unknown) {
    if(!UUID.test(listingId)) throw new BadRequestException();
    const input=this.envelope(body);
    try {
      await this.sessions.execute(input.credential);
      return await this.submitListing.execute(input.credential,input.origin,input.csrfToken,
        input.idempotencyKey,listingId,input.command);
    } catch(error){this.rethrow(error);}
  }

  @Put('listings/:listingId/media')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async replaceListingMedia(@Param('listingId') listingId:string,@Body() body:unknown) {
    if(!UUID.test(listingId)) throw new BadRequestException();
    const input=this.envelope(body);
    try {
      await this.sessions.execute(input.credential);
      return await this.setListingMedia.execute(input.credential,input.origin,input.csrfToken,
        input.idempotencyKey,listingId,input.command);
    } catch(error){this.rethrow(error);}
  }

  @Post('listings/:listingId/media/read')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async readOwnListingMedia(@Param('listingId') listingId:string,@Body() body:unknown) {
    if (!UUID.test(listingId) || !body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !('credential' in body) ||
      typeof body.credential !== 'string' || !CREDENTIAL.test(body.credential)) throw new BadRequestException();
    try {
      const session = await this.sessions.execute(body.credential);
      return await this.readListingMedia.execute(session.userId, listingId);
    } catch (error) { this.rethrow(error); }
  }

  @Post('listings/:listingId/uploads')
  @Header('Cache-Control','no-store')
  async reserveListingUpload(@Param('listingId') listingId:string,@Body() body:unknown) {
    if(!UUID.test(listingId)) throw new BadRequestException();
    const input=this.envelope(body);
    try {
      await this.sessions.execute(input.credential);
      return await this.reserveUpload.execute(input.credential,input.origin,input.csrfToken,
        input.idempotencyKey,listingId,input.command);
    } catch(error){this.rethrow(error);}
  }

  @Post('listings/:listingId/uploads/read')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async readOwnListingUploadStatuses(@Param('listingId') listingId:string,@Body() body:unknown) {
    if (!UUID.test(listingId) || !body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !('credential' in body) ||
      typeof body.credential !== 'string' || !CREDENTIAL.test(body.credential)) throw new BadRequestException();
    try {
      const session = await this.sessions.execute(body.credential);
      return await this.readListingUploadStatuses.execute(session.userId, listingId);
    } catch (error) { this.rethrow(error); }
  }

  @Post('listings/:listingId/uploads/:intentId/cancel')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async cancelOwnListingUpload(@Param('listingId') listingId:string,@Param('intentId') intentId:string,
    @Body() body:unknown) {
    if(!UUID.test(listingId)||!UUID.test(intentId)) throw new BadRequestException();
    const input=this.envelope(body);
    try {
      await this.sessions.execute(input.credential);
      return await this.cancelListingUpload.execute(input.credential,input.origin,input.csrfToken,
        input.idempotencyKey,listingId,intentId,input.command);
    } catch(error){this.rethrow(error);}
  }

  private envelope(body:unknown):CommandEnvelope {
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==5||
      !('credential' in body)||typeof body.credential!=='string'||!CREDENTIAL.test(body.credential)||
      !('csrfToken' in body)||typeof body.csrfToken!=='string'||!CREDENTIAL.test(body.csrfToken)||
      !('origin' in body)||typeof body.origin!=='string'||body.origin.length>2048||
      !('idempotencyKey' in body)||typeof body.idempotencyKey!=='string'||!UUID.test(body.idempotencyKey)||
      !('command' in body)) throw new BadRequestException();
    return body as CommandEnvelope;
  }

  private rethrow(error:unknown):never {
    if(error instanceof InvalidSellerInputError||error instanceof InvalidListingInputError) throw new BadRequestException();
    if(error instanceof InvalidSessionError||error instanceof InvalidIdentityTokenError||error instanceof ListingSessionUnavailableError) throw new UnauthorizedException();
    if(error instanceof InvalidSessionCsrfError||error instanceof SellerCommandForbiddenError) throw new ForbiddenException();
    if(error instanceof CommandConflictError) throw new ConflictException();
    if(error instanceof ListingCommandConflictError) throw new ConflictException();
    if(error instanceof ListingNotFoundError) throw new NotFoundException();
    if(error instanceof ListingUploadUnavailableError) {
      throw new ServiceUnavailableException(undefined, { cause: error });
    }
    if(error instanceof IdentityProviderUnavailableError||error instanceof SessionRefreshInProgressError) {
      throw new ServiceUnavailableException(undefined, { cause: error });
    }
    throw error;
  }
}
