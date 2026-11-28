import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { errorResponse } from '../../../../server/auth/http-error-response';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from '../../../../server/auth/bff-failure-log';
import { readInternalJson } from '../../../../server/auth/read-internal-json';
import { BrowserSellerBoundaryError, mapInternalStatus, readSellerBoundary,
  sellerResponseHeaders } from '../../../../server/seller/browser-seller-boundary';

export const runtime = 'nodejs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^[1-9][0-9]{0,18}$/;
const ITEM_FIELDS = ['listingId','status','version','currentContentVersion','title','description',
  'categoryCode','conditionCode','createdAt','updatedAt'];

export async function GET(request: NextRequest): Promise<NextResponse> {
  const context = createBffRequestContext();
  const { requestId } = context;
  let stage: BffFailureStage = 'configuration';
  const unavailable = (upstreamStatus?: number) => {
    logBffFailure(context, stage, upstreamStatus === undefined ? 'RequestFailure' : 'UpstreamHttpError',
      upstreamStatus, 'bff.listing.request.failed');
    return errorResponse(503, requestId);
  };
  try {
    const boundary = readSellerBoundary(request, false, true);
    const query = new URL(request.url).searchParams;
    if ([...query.keys()].some(key => !['limit','cursor'].includes(key)) ||
        query.getAll('limit').length > 1 || query.getAll('cursor').length > 1) return errorResponse(400, requestId);
    const rawLimit = query.get('limit');
    if (rawLimit !== null && !/^(?:[1-9]|[1-4][0-9]|50)$/.test(rawLimit)) return errorResponse(400, requestId);
    const cursor = query.get('cursor');
    if (cursor !== null && (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor))) return errorResponse(400, requestId);
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/seller/listings/read', boundary.internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type':'application/json','x-internal-service-credential':boundary.credential,'x-request-id':requestId },
      body: JSON.stringify({ credential:boundary.sessionCredential, ...(rawLimit ? {limit:Number(rawLimit)} : {}),
        ...(cursor ? {cursor} : {}) }),
    });
    if (reply.status !== 200) {
      await reply.body?.cancel();
      if (reply.status === 400 || reply.status === 401 || reply.status === 403) return errorResponse(reply.status, requestId);
      return unavailable(reply.status);
    }
    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!validPage(value)) return unavailable();
    return NextResponse.json(value, { headers:{...sellerResponseHeaders,'x-request-id':requestId} });
  } catch (error) {
    if (error instanceof BrowserSellerBoundaryError) return errorResponse(error.status, requestId);
    logBffFailure(context, stage, safeErrorType(error), undefined, 'bff.listing.request.failed');
    return errorResponse(503, requestId);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const context = createBffRequestContext();
  const { requestId } = context;
  let stage: BffFailureStage = 'configuration';
  const unavailable = (upstreamStatus?: number) => {
    logBffFailure(context, stage, upstreamStatus === undefined ? 'RequestFailure' : 'UpstreamHttpError',
      upstreamStatus, 'bff.listing.request.failed');
    return errorResponse(503, requestId);
  };
  try {
    const boundary = readSellerBoundary(request, true);
    let command: unknown;
    try { command = await readInternalJson(new Response(request.body,
      {headers:{'Content-Type':'application/json'}})); }
    catch { return errorResponse(400, requestId); }
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/seller/listings/create', boundary.internal), {
      method:'POST',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{'Content-Type':'application/json','x-internal-service-credential':boundary.credential,'x-request-id':requestId},
      body:JSON.stringify({credential:boundary.sessionCredential,csrfToken:boundary.csrfToken,
        origin:boundary.origin.origin,idempotencyKey:boundary.idempotencyKey,command}),
    });
    if (reply.status !== 201) {
      await reply.body?.cancel();
      if ([400,401,403,409].includes(reply.status)) return errorResponse(mapInternalStatus(reply.status),requestId);
      return unavailable(reply.status);
    }
    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return unavailable();
    const result=value as Record<string,unknown>;
    if (Object.keys(result).length!==3 || typeof result.listingId!=='string' || !UUID.test(result.listingId) ||
      result.status!=='DRAFT' || result.version!=='1') return unavailable();
    return NextResponse.json(result,{status:201,headers:{...sellerResponseHeaders,'x-request-id':requestId}});
  } catch (error) {
    if (error instanceof BrowserSellerBoundaryError) return errorResponse(error.status,requestId);
    logBffFailure(context,stage,safeErrorType(error),undefined,'bff.listing.request.failed');
    return errorResponse(503,requestId);
  }
}

function validPage(value: unknown): value is {items:unknown[];nextCursor:string|null} {
  if (!value || typeof value!=='object' || Array.isArray(value)) return false;
  const page=value as Record<string,unknown>;
  if (Object.keys(page).length!==2 || !Array.isArray(page.items) || page.items.length>50 ||
      !(page.nextCursor===null || (typeof page.nextCursor==='string' && page.nextCursor.length<=512 && /^[A-Za-z0-9_-]+$/.test(page.nextCursor)))) return false;
  return page.items.every(item=>{
    if (!item || typeof item!=='object' || Array.isArray(item)) return false;
    const data=item as Record<string,unknown>;
    return Object.keys(data).length===ITEM_FIELDS.length && ITEM_FIELDS.every(field=>field in data) &&
      typeof data.listingId==='string' && UUID.test(data.listingId) &&
      typeof data.status==='string' && ['DRAFT','PENDING_REVIEW','REJECTED','APPROVED','PUBLISHED','SUSPENDED','ARCHIVED'].includes(data.status) &&
      typeof data.version==='string' && VERSION.test(data.version) && typeof data.currentContentVersion==='string' && VERSION.test(data.currentContentVersion) &&
      typeof data.title==='string' && typeof data.description==='string' && typeof data.categoryCode==='string' && typeof data.conditionCode==='string' &&
      typeof data.createdAt==='string' && !Number.isNaN(Date.parse(data.createdAt)) &&
      typeof data.updatedAt==='string' && !Number.isNaN(Date.parse(data.updatedAt));
  });
}
