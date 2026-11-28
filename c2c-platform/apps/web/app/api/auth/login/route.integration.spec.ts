import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { Logger } from '@nestjs/common';
import { POST } from './route';
import { GET as callback } from '../callback/route';
import { GET as readSession } from '../session/route';
import { GET as readCsrf } from '../csrf/route';
import { POST as logout } from '../logout/route';
import { POST as startStepUp } from '../step-up/route';
import { GET as completeStepUp } from '../step-up/callback/route';
import { POST as recordActivity } from '../session/activity/route';
import { POST as continueSession } from '../session/continue/route';
import { GET as readSellerProfile, POST as submitSellerProfile } from '../../seller/profile/route';
import { POST as reviewSellerProfile } from '../../moderation/sellers/[sellerId]/review/route';
import { bootstrapInternal } from '../../../../../api/src/internal-main';
import { createDisposableTestDatabase } from '../../../../../../packages/backend/test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../../../packages/backend/src/infrastructure/database/migration-runner';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const { load } = createRequire(__filename)('js-yaml') as { load(source: string): unknown };
type JsonContract = { $ref?:string;required?:string[];additionalProperties?:boolean;properties?:Record<string,unknown> };
type BffResponseContract = { $ref?: string; headers?: Record<string, unknown>;
  content?: { 'application/json': { schema: JsonContract } } };
const browserContract = load(readFileSync(resolve(__dirname, '../../../../../../packages/contracts/bff-openapi.yaml'), 'utf8')) as {
  paths: Record<string, Record<string, { responses: Record<string, BffResponseContract> }>>;
  components: { responses: Record<string, BffResponseContract>;schemas:Record<string,JsonContract> };
};
async function assertBrowserContract(path: string, method: string, response: Response) {
  let contract = browserContract.paths[path][method].responses[String(response.status)];
  expect(contract).toBeDefined();
  if (contract.$ref) contract = browserContract.components.responses[contract.$ref.split('/').pop()!];
  expect(response.headers.get('cache-control')).toBe('no-store');
  for (const header of Object.keys(contract.headers ?? {})) expect(response.headers.has(header)).toBe(true);
  let schema = contract.content?.['application/json'].schema;
  if(schema?.$ref) schema=browserContract.components.schemas[schema.$ref.split('/').pop()!];
  if (schema) {
    const body = await response.clone().json();
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(body).sort()).toEqual([...(schema.required??[])].sort());
    expect(Object.keys(body).every(key => key in (schema.properties??{}))).toBe(true);
  }
}

describe('BFF login initiation with the real internal listener', () => {
  it('redirects with a distinct HttpOnly binding cookie for each attempt', async () => {
    const fixture = await createDisposableTestDatabase();
    await runMigrationsWithAdvisoryLock(fixture.dataSource);
    const [{ now_seconds: databaseTimeSeconds }] = await fixture.dataSource.query(
      'SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS now_seconds',
    ) as Array<{ now_seconds: string }>;
    const providerTimeSeconds = Number(databaseTimeSeconds);
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    let nonce: string | null = null;
    let challenge: string | null = null;
    let mfaEvidence = false;
    let failTokenExchange = false;
    let providerSubject = 'browser-fixture';
    const issuer = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture';
    const jwt = (claims: Record<string, unknown>) => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ iss: issuer, sub: providerSubject,
        exp: Math.floor(Date.now() / 1000) + 900, ...claims })).toString('base64url');
      const value = `${header}.${payload}`;
      return `${value}.${sign('RSA-SHA256', Buffer.from(value), keys.privateKey).toString('base64url')}`;
    };
    const provider = createHttpServer(async (request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/jwks') {
        response.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }),
          kid: 'fixture', alg: 'RS256', use: 'sig' }] })); return;
      }
      let body = '';
      for await (const chunk of request) body += chunk.toString();
      const form = new URLSearchParams(body);
      if (failTokenExchange && request.url === '/oauth2/token') {
        response.writeHead(503).end('{}'); return;
      }
      if (request.url !== '/oauth2/token' || form.get('code') !== 'fixture-code' ||
          createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== challenge) {
        response.writeHead(400).end('{}'); return;
      }
      response.end(JSON.stringify({
        access_token: jwt({ token_use: 'access', client_id: 'fixture', scope: 'openid email' }),
        id_token: jwt({ token_use: 'id', aud: 'fixture', email_verified: true, nonce,
          ...(mfaEvidence ? { amr: ['mfa'], auth_time: providerTimeSeconds } : {}) }),
        refresh_token: 'fixture-refresh', token_type: 'Bearer',
      }));
    });
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
    const providerBase = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    const values = {
      DATABASE_URL: (fixture.dataSource.options as { url: string }).url,
      INTERNAL_API_PORT: String(port), IDENTITY_MODE: 'local', WEB_ORIGIN: 'http://localhost:3000',
      INTERNAL_IDENTITY_BASE_URL: `http://127.0.0.1:${port}`,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url'),
      IDENTITY_LOCAL_KEY: randomBytes(32).toString('base64'),
      COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture',
      COGNITO_CLIENT_ID: 'fixture', COGNITO_JWKS_URI: `${providerBase}/jwks`,
      COGNITO_TOKEN_ENDPOINT: `${providerBase}/oauth2/token`,
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
    };
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const app = await bootstrapInternal();
      try {
        const response = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/login`, {
          method: 'POST', headers: { Origin: values.WEB_ORIGIN },
        }));
        expect(response.status).toBe(303);
        await assertBrowserContract('/api/auth/login', 'post', response);
        const location = new URL(response.headers.get('location')!);
        expect(location.searchParams.get('scope')).toBe('openid email aws.cognito.signin.user.admin');
        const state = location.searchParams.get('state');
        expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const cookie = response.cookies.get(`auction-login-local-${state}`)!;
        expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/api/auth/callback', maxAge: 300 });
        expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.text()).not.toContain(values.INTERNAL_SERVICE_CREDENTIAL);
        const second = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/login`, {
          method: 'POST', headers: { Origin: values.WEB_ORIGIN },
        }));
        expect(second.status).toBe(303);
        expect(second.cookies.getAll()[0].name).not.toBe(cookie.name);

        const providerFailureAttempt = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/login`, {
          method: 'POST', headers: { Origin: values.WEB_ORIGIN },
        }));
        const providerFailureUrl = new URL(providerFailureAttempt.headers.get('location')!);
        const providerFailureCookie = providerFailureAttempt.cookies.getAll()[0];
        failTokenExchange = true;
        const callbackLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const callbackInternalLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        try {
          const failedCallback = await callback(new NextRequest(
            `${values.WEB_ORIGIN}/api/auth/callback?state=${providerFailureUrl.searchParams.get('state')}&code=fixture-code`, {
              headers: { Cookie: `${providerFailureCookie.name}=${providerFailureCookie.value}` },
            }));
          const failureBody = await failedCallback.json() as { requestId: string };
          expect(failedCallback.status).toBe(503);
          expect(failedCallback.headers.get('x-request-id')).toBe(failureBody.requestId);
          const bffRecord = JSON.parse(String(callbackLog.mock.calls.at(-1)?.[0]));
          expect(bffRecord).toMatchObject({ level: 'error', event: 'bff.auth.request.failed',
            requestId: failureBody.requestId, stage: 'internal_identity', dependency: 'internal_identity',
            status: 503, errorCode: 'SERVICE_UNAVAILABLE', upstreamStatus: 503 });
          const internalRecord = JSON.parse(String(callbackInternalLog.mock.calls.at(-1)?.[0]));
          expect(internalRecord).toMatchObject({ event: 'http.request.failed', status: 503,
            requestId: failureBody.requestId });
          expect(JSON.stringify([failureBody, bffRecord, internalRecord])).not.toContain('fixture-refresh');
        } finally {
          callbackLog.mockRestore();
          callbackInternalLog.mockRestore();
          failTokenExchange = false;
        }
        nonce = location.searchParams.get('nonce');
        challenge = location.searchParams.get('code_challenge');
        const callbackRequest = () => new NextRequest(
          `${values.WEB_ORIGIN}/api/auth/callback?state=${state}&code=fixture-code`, {
            headers: { Cookie: `${cookie.name}=${cookie.value}` },
          });
        const unbound = await callback(new NextRequest(
          `${values.WEB_ORIGIN}/api/auth/callback?state=${state}&code=fixture-code`));
        expect(unbound.status).toBe(401);
        expect(unbound.cookies.get('auction-session-local')).toBeUndefined();
        const crossed = await callback(new NextRequest(
          `${values.WEB_ORIGIN}/api/auth/callback?state=${state}&code=fixture-code`, {
            headers: { Cookie: `${cookie.name}=${second.cookies.getAll()[0].value}` },
          }));
        expect(crossed.status).toBe(401);
        expect(crossed.cookies.get('auction-session-local')).toBeUndefined();
        const completed = await callback(callbackRequest());
        await assertBrowserContract('/api/auth/callback', 'get', completed);
        expect(completed.status).toBe(303);
        expect(completed.headers.get('location')).toBe(`${values.WEB_ORIGIN}/`);
        const sessionCookie = completed.cookies.get('auction-session-local')!;
        expect(sessionCookie).toMatchObject({ httpOnly: true, secure: false, sameSite: 'lax', path: '/' });
        expect(sessionCookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const csrf = completed.cookies.get('auction-csrf-local')!;
        expect(csrf).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/' });
        const [stored] = await fixture.dataSource.query(`SELECT absolute_expires_at, csrf_token_hash
          FROM identity.sessions WHERE credential_hash = $1`,
        [createHash('sha256').update(sessionCookie.value).digest('hex')]);
        expect(sessionCookie.expires).toBeInstanceOf(Date);
        expect((sessionCookie.expires as Date).getTime()).toBeLessThanOrEqual(stored.absolute_expires_at.getTime());
        expect(stored.csrf_token_hash).toBe(createHash('sha256').update(csrf.value).digest('hex'));
        expect(completed.cookies.get(cookie.name)?.maxAge).toBe(0);
        expect(completed.cookies.get(second.cookies.getAll()[0].name)).toBeUndefined();
        expect(completed.headers.get('cache-control')).toBe('no-store');
        expect(await completed.text()).not.toContain(sessionCookie.value);
        const sessionRequest = () => new NextRequest(`${values.WEB_ORIGIN}/api/auth/session`, {
          headers: { Cookie: `auction-session-local=${sessionCookie.value}; auction-csrf-local=${csrf.value}` },
        });
        const sessionView = await readSession(sessionRequest());
        await assertBrowserContract('/api/auth/session', 'get', sessionView);
        expect(sessionView.status).toBe(200);
        const view = await sessionView.json();
        expect(view).toEqual({ userId: expect.stringMatching(/^[0-9a-f-]{36}$/), emailVerified: true,
          sessionKind: 'USER', permissions: [], expiresAt: expect.any(String), absoluteExpiresAt: expect.any(String) });
        expect(sessionView.headers.get('cache-control')).toBe('no-store');
        expect(sessionView.cookies.getAll()).toEqual([]);
        expect(JSON.stringify(view)).not.toContain(sessionCookie.value);
        expect(JSON.stringify(view)).not.toContain(csrf.value);
        const csrfRequest = (credential: string, csrfValue: string) => new NextRequest(`${values.WEB_ORIGIN}/api/auth/csrf`, {
          headers: { Cookie: `auction-session-local=${credential}; auction-csrf-local=${csrfValue}` },
        });
        const validCsrfServiceCredential = process.env.INTERNAL_SERVICE_CREDENTIAL;
        process.env.INTERNAL_SERVICE_CREDENTIAL = randomBytes(32).toString('base64url');
        const csrfRejectionLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          const rejectedCsrf = await readCsrf(csrfRequest(sessionCookie.value, csrf.value));
          const rejectedBody = await rejectedCsrf.json() as { requestId: string };
          expect(rejectedCsrf.status).toBe(401);
          expect(rejectedCsrf.headers.get('x-request-id')).toBe(rejectedBody.requestId);
          const rejectionRecord = JSON.parse(String(csrfRejectionLog.mock.calls.at(-1)?.[0]));
          expect(rejectionRecord).toMatchObject({ event: 'http.request.rejected', status: 401,
            requestId: rejectedBody.requestId });
        } finally {
          csrfRejectionLog.mockRestore();
          process.env.INTERNAL_SERVICE_CREDENTIAL = validCsrfServiceCredential;
        }
        const csrfView = await readCsrf(csrfRequest(sessionCookie.value, csrf.value));
        await assertBrowserContract('/api/auth/csrf', 'get', csrfView);
        expect(csrfView.status).toBe(200);
        expect(await csrfView.json()).toEqual({ csrfToken: csrf.value });
        expect(csrfView.headers.get('cache-control')).toBe('no-store');
        expect(csrfView.cookies.getAll()).toEqual([]);
        nonce = new URL(second.headers.get('location')!).searchParams.get('nonce');
        challenge = new URL(second.headers.get('location')!).searchParams.get('code_challenge');
        const secondAttemptCookie = second.cookies.getAll()[0];
        const secondState = new URL(second.headers.get('location')!).searchParams.get('state');
        const secondCompleted = await callback(new NextRequest(
          `${values.WEB_ORIGIN}/api/auth/callback?state=${secondState}&code=fixture-code`, {
            headers: { Cookie: `${secondAttemptCookie.name}=${secondAttemptCookie.value}` },
          }));
        expect(secondCompleted.status).toBe(303);
        const otherCsrf = secondCompleted.cookies.get('auction-csrf-local')!.value;
        const crossedCsrf = await readCsrf(csrfRequest(sessionCookie.value, otherCsrf));
        expect(crossedCsrf.status).toBe(403);
        expect(crossedCsrf.cookies.getAll()).toEqual([]);
        expect((await readSession(new NextRequest(`${values.WEB_ORIGIN}/api/auth/session`))).status).toBe(401);
        expect((await readSession(new NextRequest(`${values.WEB_ORIGIN}/api/auth/session`, {
          headers: { Cookie: `auction-session-local=${sessionCookie.value}`, Origin: 'https://attacker.example' },
        }))).status).toBe(403);
        const [snapshot] = await fixture.dataSource.query(`SELECT s.id, s.idle_expires_at, s.last_activity_at,
          t.access_expires_at FROM identity.sessions s JOIN identity.session_provider_tokens t ON t.session_id = s.id
          WHERE s.credential_hash = $1`, [createHash('sha256').update(sessionCookie.value).digest('hex')]);
        await fixture.dataSource.query(`UPDATE identity.session_provider_tokens SET
          access_expires_at = clock_timestamp() - interval '1 minute', refresh_lease_token = $2,
          refresh_lease_until = clock_timestamp() + interval '15 seconds' WHERE session_id = $1`, [snapshot.id, randomUUID()]);
        const refreshing = await readSession(sessionRequest());
        expect(refreshing.status).toBe(503);
        expect(refreshing.cookies.getAll()).toEqual([]);
        await fixture.dataSource.query(`UPDATE identity.session_provider_tokens SET access_expires_at = $2,
          refresh_lease_token = NULL, refresh_lease_until = NULL WHERE session_id = $1`, [snapshot.id, snapshot.access_expires_at]);
        expect((await readSession(sessionRequest())).status).toBe(200);
        expect(await fixture.dataSource.query('SELECT idle_expires_at, last_activity_at FROM identity.sessions WHERE id = $1', [snapshot.id]))
          .toEqual([{ idle_expires_at: snapshot.idle_expires_at, last_activity_at: snapshot.last_activity_at }]);
        const replay = await callback(callbackRequest());
        expect(replay.status).toBe(401);
        expect(replay.cookies.get('auction-session-local')).toBeUndefined();
        expect(await fixture.dataSource.query('SELECT revoked_at FROM identity.sessions'))
          .toEqual([{ revoked_at: null }, { revoked_at: null }]);
        expect(await fixture.dataSource.query('SELECT count(*)::int AS count FROM identity.sessions'))
          .toEqual([{ count: 2 }]);
        const logoutRequest = (scope: string, token = csrf.value, origin = values.WEB_ORIGIN) =>
          new NextRequest(`${values.WEB_ORIGIN}/api/auth/logout`, { method: 'POST',
            headers: { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': token,
              Cookie: `auction-session-local=${sessionCookie.value}; auction-csrf-local=${csrf.value}` },
            body: JSON.stringify({ scope }) });
        const wrongOriginLogout = await logout(logoutRequest('CURRENT', csrf.value, 'https://attacker.example'));
        expect(wrongOriginLogout.status).toBe(403);
        expect(wrongOriginLogout.cookies.getAll()).toEqual([]);
        const wrongCsrfLogout = await logout(logoutRequest('CURRENT', otherCsrf));
        expect(wrongCsrfLogout.status).toBe(403);
        expect(wrongCsrfLogout.cookies.getAll()).toEqual([]);
        const validLogoutServiceCredential = process.env.INTERNAL_SERVICE_CREDENTIAL;
        process.env.INTERNAL_SERVICE_CREDENTIAL = randomBytes(32).toString('base64url');
        const rejectedLogoutLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          const rejectedLogout = await logout(logoutRequest('CURRENT'));
          const rejectedBody = await rejectedLogout.json() as { requestId: string };
          expect(rejectedLogout.status).toBe(401);
          expect(rejectedLogout.headers.get('x-request-id')).toBe(rejectedBody.requestId);
          expect(rejectedLogout.cookies.getAll()).toEqual([]);
          const rejectionRecord = JSON.parse(String(rejectedLogoutLog.mock.calls.at(-1)?.[0]));
          expect(rejectionRecord).toMatchObject({ event: 'http.request.rejected', status: 401,
            requestId: rejectedBody.requestId });
        } finally {
          rejectedLogoutLog.mockRestore();
          process.env.INTERNAL_SERVICE_CREDENTIAL = validLogoutServiceCredential;
        }
        const loggedOut = await logout(logoutRequest('CURRENT'));
        await assertBrowserContract('/api/auth/logout', 'post', loggedOut);
        expect(loggedOut.status).toBe(202);
        const logoutBody = await loggedOut.json();
        expect(logoutBody).toEqual({ localRevoked: true, providerStatus: 'PENDING', providerLogoutUrl: expect.any(String) });
        const providerLogout = new URL(logoutBody.providerLogoutUrl);
        expect(providerLogout.origin + providerLogout.pathname).toBe(`${providerBase}/logout`);
        expect([...providerLogout.searchParams.entries()].sort()).toEqual([
          ['client_id', 'fixture'], ['logout_uri', `${values.WEB_ORIGIN}/`],
        ]);
        expect(JSON.stringify(logoutBody)).not.toContain(sessionCookie.value);
        expect(JSON.stringify(logoutBody)).not.toContain(csrf.value);
        expect(loggedOut.headers.get('cache-control')).toBe('no-store');
        for (const name of ['auction-session-local', 'auction-csrf-local']) {
          expect(loggedOut.cookies.get(name)).toMatchObject({ value: '', path: '/', maxAge: 0, httpOnly: true, sameSite: 'lax' });
        }
        expect(await fixture.dataSource.query('SELECT count(*)::int AS count FROM identity.sessions WHERE revoked_at IS NULL'))
          .toEqual([{ count: 1 }]);
        const logoutReplay = await logout(logoutRequest('CURRENT'));
        expect(logoutReplay.status).toBe(202);
        expect(await fixture.dataSource.query('SELECT count(*)::int AS count FROM identity.provider_sign_out_operations'))
          .toEqual([{ count: 1 }]);
        expect((await readSession(sessionRequest())).status).toBe(401);
        expect((await readCsrf(csrfRequest(sessionCookie.value, csrf.value))).status).toBe(401);
        const secondSession = secondCompleted.cookies.get('auction-session-local')!.value;
        const stepRequest = (token = otherCsrf) => new NextRequest(`${values.WEB_ORIGIN}/api/auth/step-up`, {
          method: 'POST', headers: { Origin: values.WEB_ORIGIN, 'X-CSRF-Token': token,
            Cookie: `auction-session-local=${secondSession}; auction-csrf-local=${otherCsrf}` },
        });
        const invalidStep = await startStepUp(stepRequest(csrf.value));
        expect(invalidStep.status).toBe(403);
        expect(invalidStep.cookies.getAll()).toEqual([]);
        const validStepUpServiceCredential = process.env.INTERNAL_SERVICE_CREDENTIAL;
        process.env.INTERNAL_SERVICE_CREDENTIAL = randomBytes(32).toString('base64url');
        const stepUpRejectionLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          const rejectedStepUp = await startStepUp(stepRequest());
          const rejectedBody = await rejectedStepUp.json() as { requestId: string };
          expect(rejectedStepUp.status).toBe(401);
          expect(rejectedStepUp.headers.get('x-request-id')).toBe(rejectedBody.requestId);
          expect(rejectedStepUp.cookies.getAll()).toEqual([]);
          const rejectionRecord = JSON.parse(String(stepUpRejectionLog.mock.calls.at(-1)?.[0]));
          expect(rejectionRecord).toMatchObject({ event: 'http.request.rejected', status: 401,
            requestId: rejectedBody.requestId });
        } finally {
          stepUpRejectionLog.mockRestore();
          process.env.INTERNAL_SERVICE_CREDENTIAL = validStepUpServiceCredential;
        }
        const stepping = await startStepUp(stepRequest());
        await assertBrowserContract('/api/auth/step-up', 'post', stepping);
        expect(stepping.status).toBe(303);
        const stepUrl = new URL(stepping.headers.get('location')!);
        expect(stepUrl.searchParams.get('scope')).toBe('openid email aws.cognito.signin.user.admin');
        expect(stepUrl.origin + stepUrl.pathname).toBe(`${providerBase}/oauth2/authorize`);
        expect(stepUrl.searchParams.get('redirect_uri')).toBe(`${values.WEB_ORIGIN}/api/auth/step-up/callback`);
        let stepState = stepUrl.searchParams.get('state')!;
        expect(stepping.cookies.get(`auction-step-up-local-${stepState}`)).toMatchObject({
          httpOnly: true, sameSite: 'lax', path: '/api/auth/step-up/callback', maxAge: 300,
        });
        expect(stepping.cookies.get('auction-session-local')).toBeUndefined();
        await fixture.dataSource.query(`INSERT INTO identity.role_grants (user_id,role_code)
          SELECT user_id,'MODERATOR' FROM identity.sessions WHERE credential_hash=$1`,
          [createHash('sha256').update(secondSession).digest('hex')]);
        nonce=stepUrl.searchParams.get('nonce'); challenge=stepUrl.searchParams.get('code_challenge'); mfaEvidence=true;
        let stepCookie=stepping.cookies.get(`auction-step-up-local-${stepState}`)!;
        const stepCallbackRequest=()=>new NextRequest(`${values.WEB_ORIGIN}/api/auth/step-up/callback?state=${stepState}&code=fixture-code`,{
          headers:{Cookie:`auction-session-local=${secondSession}; ${stepCookie.name}=${stepCookie.value}`},
        });
        failTokenExchange = true;
        const stepCallbackBffLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const stepCallbackInternalLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        try {
          const failedStepCallback = await completeStepUp(stepCallbackRequest());
          const failedBody = await failedStepCallback.json() as { requestId: string };
          expect(failedStepCallback.status).toBe(503);
          expect(failedStepCallback.headers.get('x-request-id')).toBe(failedBody.requestId);
          expect(failedStepCallback.cookies.get(stepCookie.name)?.maxAge).toBe(0);
          const bffRecord = JSON.parse(String(stepCallbackBffLog.mock.calls.at(-1)?.[0]));
          expect(bffRecord).toMatchObject({ event: 'bff.auth.request.failed', requestId: failedBody.requestId,
            stage: 'internal_identity', dependency: 'internal_identity', upstreamStatus: 503 });
          const internalRecord = JSON.parse(String(stepCallbackInternalLog.mock.calls.at(-1)?.[0]));
          expect(internalRecord).toMatchObject({ event: 'http.request.failed', requestId: failedBody.requestId,
            status: 503 });
          expect(JSON.stringify([failedBody, bffRecord, internalRecord]))
            .not.toMatch(/fixture-code|fixture-refresh|oauth2\/token|fixture\.refresh/i);
        } finally {
          stepCallbackBffLog.mockRestore();
          stepCallbackInternalLog.mockRestore();
          failTokenExchange = false;
        }
        const retryStepUp = await startStepUp(stepRequest());
        expect(retryStepUp.status).toBe(303);
        const retryStepUpUrl = new URL(retryStepUp.headers.get('location')!);
        stepState = retryStepUpUrl.searchParams.get('state')!;
        stepCookie = retryStepUp.cookies.get(`auction-step-up-local-${stepState}`)!;
        nonce = retryStepUpUrl.searchParams.get('nonce');
        challenge = retryStepUpUrl.searchParams.get('code_challenge');
        const stepped=await completeStepUp(stepCallbackRequest());
        await assertBrowserContract('/api/auth/step-up/callback','get',stepped);
        expect(stepped.status).toBe(303);
        expect(stepped.headers.get('location')).toBe(`${values.WEB_ORIGIN}/`);
        const privilegedCookie=stepped.cookies.get('auction-session-local')!;
        const privilegedCsrf=stepped.cookies.get('auction-csrf-local')!;
        expect(privilegedCookie.value).not.toBe(secondSession);
        expect(privilegedCsrf.value).not.toBe(otherCsrf);
        expect(privilegedCookie).toMatchObject({httpOnly:true,sameSite:'lax',path:'/'});
        const [privilegedStored]=await fixture.dataSource.query('SELECT absolute_expires_at FROM identity.sessions WHERE credential_hash=$1',
          [createHash('sha256').update(privilegedCookie.value).digest('hex')]);
        expect(privilegedCookie.expires).toEqual(privilegedStored.absolute_expires_at);
        expect(stepped.cookies.get(stepCookie.name)).toMatchObject({value:'',path:'/api/auth/step-up/callback',maxAge:0});
        const privileged=await readSession(new NextRequest(`${values.WEB_ORIGIN}/api/auth/session`,{
          headers:{Cookie:`auction-session-local=${privilegedCookie.value}`},
        }));
        expect(privileged.status).toBe(200);
        expect(await privileged.json()).toMatchObject({sessionKind:'PRIVILEGED',permissions:['listing.review','seller.review']});
        const stepReplay=await completeStepUp(stepCallbackRequest());
        expect(stepReplay.status).toBe(401);
        expect(stepReplay.cookies.get('auction-session-local')).toBeUndefined();
        expect((await readSession(new NextRequest(`${values.WEB_ORIGIN}/api/auth/session`,{
          headers:{Cookie:`auction-session-local=${secondSession}`},
        }))).status).toBe(401);

        providerSubject='seller-fixture'; mfaEvidence=false;
        const sellerLogin=await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/login`,{
          method:'POST',headers:{Origin:values.WEB_ORIGIN},
        }));
        const sellerAuthorize=new URL(sellerLogin.headers.get('location')!);
        nonce=sellerAuthorize.searchParams.get('nonce'); challenge=sellerAuthorize.searchParams.get('code_challenge');
        const sellerState=sellerAuthorize.searchParams.get('state');
        const sellerAttempt=sellerLogin.cookies.get(`auction-login-local-${sellerState}`)!;
        const sellerCompleted=await callback(new NextRequest(
          `${values.WEB_ORIGIN}/api/auth/callback?state=${sellerState}&code=fixture-code`,{
            headers:{Cookie:`${sellerAttempt.name}=${sellerAttempt.value}`},
          }));
        expect(sellerCompleted.status).toBe(303);
        const sellerCredential=sellerCompleted.cookies.get('auction-session-local')!.value;
        const sellerCsrf=sellerCompleted.cookies.get('auction-csrf-local')!.value;
        const sellerCookie=`auction-session-local=${sellerCredential}; auction-csrf-local=${sellerCsrf}`;
        const activityRequest=(token=sellerCsrf,path='activity')=>new NextRequest(
          `${values.WEB_ORIGIN}/api/auth/session/${path}`,{method:'POST',headers:{Origin:values.WEB_ORIGIN,
            'X-CSRF-Token':token,Cookie:sellerCookie}});
        await fixture.dataSource.query(`UPDATE identity.sessions SET created_at=created_at-interval '10 minutes',
          last_activity_at=created_at-interval '10 minutes',
          idle_expires_at=clock_timestamp()+interval '1 hour' WHERE credential_hash=$1`,
        [createHash('sha256').update(sellerCredential).digest('hex')]);
        const validActivityServiceCredential = process.env.INTERNAL_SERVICE_CREDENTIAL;
        process.env.INTERNAL_SERVICE_CREDENTIAL = randomBytes(32).toString('base64url');
        const activityRejectionLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          for (const request of [activityRequest(), activityRequest(sellerCsrf, 'continue')]) {
            const rejected = request.url.endsWith('/continue') ? await continueSession(request) : await recordActivity(request);
            const rejectedBody = await rejected.json() as { requestId: string };
            expect(rejected.status).toBe(401);
            expect(rejected.headers.get('x-request-id')).toBe(rejectedBody.requestId);
            const rejectionRecord = JSON.parse(String(activityRejectionLog.mock.calls.at(-1)?.[0]));
            expect(rejectionRecord).toMatchObject({ event: 'http.request.rejected', status: 401,
              requestId: rejectedBody.requestId });
          }
        } finally {
          activityRejectionLog.mockRestore();
          process.env.INTERNAL_SERVICE_CREDENTIAL = validActivityServiceCredential;
        }
        const activity=await recordActivity(activityRequest());
        await assertBrowserContract('/api/auth/session/activity','post',activity);
        expect(activity.status).toBe(204);
        expect(activity.headers.get('cache-control')).toBe('no-store');
        expect(await activity.text()).toBe('');
        const [afterActivity]=await fixture.dataSource.query(`SELECT last_activity_at>clock_timestamp()-interval '1 minute' AS recent,
          version FROM identity.sessions WHERE credential_hash=$1`,[createHash('sha256').update(sellerCredential).digest('hex')]);
        expect(afterActivity.recent).toBe(true);
        await fixture.dataSource.query(`UPDATE identity.sessions SET last_activity_at=last_activity_at-interval '1 minute'
          WHERE credential_hash=$1`,[createHash('sha256').update(sellerCredential).digest('hex')]);
        const continued=await continueSession(activityRequest(sellerCsrf,'continue'));
        await assertBrowserContract('/api/auth/session/continue','post',continued);
        expect(continued.status).toBe(204);
        const [afterContinue]=await fixture.dataSource.query('SELECT version FROM identity.sessions WHERE credential_hash=$1',
          [createHash('sha256').update(sellerCredential).digest('hex')]);
        expect(BigInt(afterContinue.version)).toBe(
          BigInt(afterActivity.version) + BigInt(1),
        );
        expect((await recordActivity(activityRequest(otherCsrf))).status).toBe(403);
        const emptyProfile=await readSellerProfile(new NextRequest(`${values.WEB_ORIGIN}/api/seller/profile`,{
          headers:{Cookie:sellerCookie},
        }));
        await assertBrowserContract('/api/seller/profile','get',emptyProfile);
        expect(emptyProfile.status).toBe(200);
        expect(emptyProfile.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
        expect(await emptyProfile.json()).toEqual({profile:null});
        const validSellerReadCredential=process.env.INTERNAL_SERVICE_CREDENTIAL;
        process.env.INTERNAL_SERVICE_CREDENTIAL=randomBytes(32).toString('base64url');
        const sellerReadBffLog=jest.spyOn(console,'error').mockImplementation(()=>undefined);
        const sellerReadInternalLog=jest.spyOn(Logger.prototype,'warn').mockImplementation(()=>undefined);
        try {
          const failedSellerRead=await readSellerProfile(new NextRequest(`${values.WEB_ORIGIN}/api/seller/profile`,{
            headers:{Cookie:sellerCookie},
          }));
          const body=await failedSellerRead.json() as {requestId:string};
          expect(failedSellerRead.status).toBe(401);
          expect(failedSellerRead.headers.get('x-request-id')).toBe(body.requestId);
          expect(JSON.parse(String(sellerReadInternalLog.mock.calls.at(-1)?.[0]))).toMatchObject({
            event:'http.request.rejected',status:401,requestId:body.requestId,
          });
        } finally {
          sellerReadBffLog.mockRestore();
          sellerReadInternalLog.mockRestore();
          process.env.INTERNAL_SERVICE_CREDENTIAL=validSellerReadCredential;
        }
        const submissionKey=randomUUID();
        const sellerSubmission=(command:unknown={testData:true,fakeDisplayName:' Fixture seller ',
          fakeDescription:' Fixture seller description ',expectedVersion:null},origin=values.WEB_ORIGIN)=>new NextRequest(`${values.WEB_ORIGIN}/api/seller/profile`,{
          method:'POST',headers:{Origin:origin,'Content-Type':'application/json',
            'X-CSRF-Token':sellerCsrf,'Idempotency-Key':submissionKey,Cookie:sellerCookie},
          body:JSON.stringify(command),
        });
        const injected=await submitSellerProfile(sellerSubmission({testData:true,fakeDisplayName:'Fixture seller',
          fakeDescription:'Fixture seller description',expectedVersion:null,userId:randomUUID()}));
        expect(injected.status).toBe(400);
        await assertBrowserContract('/api/seller/profile','post',injected);
        const wrongOriginSubmission=await submitSellerProfile(sellerSubmission(undefined,'https://attacker.example'));
        expect(wrongOriginSubmission.status).toBe(403);
        const submitted=await submitSellerProfile(sellerSubmission());
        await assertBrowserContract('/api/seller/profile','post',submitted);
        expect(submitted.status).toBe(201);
        expect(submitted.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
        expect(submitted.headers.get('cache-control')).toBe('no-store');
        const submittedBody=await submitted.json();
        expect(submittedBody).toEqual({sellerId:expect.stringMatching(/^[0-9a-f-]{36}$/),
          profileVersion:'1',status:'PENDING_REVIEW'});
        expect(await (await submitSellerProfile(sellerSubmission())).json()).toEqual(submittedBody);
        const reusedKey=await submitSellerProfile(sellerSubmission({testData:true,fakeDisplayName:'Changed fixture',
          fakeDescription:'Fixture seller description',expectedVersion:null}));
        expect(reusedKey.status).toBe(409);
        await assertBrowserContract('/api/seller/profile','post',reusedKey);
        const ownProfile=await readSellerProfile(new NextRequest(`${values.WEB_ORIGIN}/api/seller/profile`,{
          headers:{Cookie:sellerCookie},
        }));
        expect(await ownProfile.json()).toEqual({profile:{sellerId:submittedBody.sellerId,profileVersion:'1',
          status:'PENDING_REVIEW',testData:true,fakeDisplayName:'Fixture seller',
          fakeDescription:'Fixture seller description'}});
        const reviewRequest=(credential:string,token:string)=>new NextRequest(
          `${values.WEB_ORIGIN}/api/moderation/sellers/${submittedBody.sellerId}/review`,{
            method:'POST',headers:{Origin:values.WEB_ORIGIN,'Content-Type':'application/json',
              'X-CSRF-Token':token,'Idempotency-Key':randomUUID(),
              Cookie:`auction-session-local=${credential}; auction-csrf-local=${token}`},
            body:JSON.stringify({testData:true,profileVersion:'1',decision:'APPROVED',reason:'Fixture evidence accepted'}),
          });
        const userReview=await reviewSellerProfile(reviewRequest(sellerCredential,sellerCsrf),{
          params:Promise.resolve({sellerId:submittedBody.sellerId}),
        });
        await assertBrowserContract('/api/moderation/sellers/{sellerId}/review','post',userReview);
        expect(userReview.status).toBe(403);
        providerSubject='browser-fixture';
        const reviewed=await reviewSellerProfile(reviewRequest(privilegedCookie.value,privilegedCsrf.value),{
          params:Promise.resolve({sellerId:submittedBody.sellerId}),
        });
        await assertBrowserContract('/api/moderation/sellers/{sellerId}/review','post',reviewed);
        expect(reviewed.status).toBe(200);
        expect(reviewed.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
        expect(await reviewed.json()).toEqual({sellerId:submittedBody.sellerId,profileVersion:'1',status:'APPROVED'});
        const validReviewCredential=process.env.INTERNAL_SERVICE_CREDENTIAL;
        process.env.INTERNAL_SERVICE_CREDENTIAL=randomBytes(32).toString('base64url');
        const reviewBffLog=jest.spyOn(console,'error').mockImplementation(()=>undefined);
        const reviewInternalLog=jest.spyOn(Logger.prototype,'warn').mockImplementation(()=>undefined);
        try {
          const failedReview=await reviewSellerProfile(reviewRequest(privilegedCookie.value,privilegedCsrf.value),{
            params:Promise.resolve({sellerId:submittedBody.sellerId}),
          });
          const body=await failedReview.json() as {requestId:string};
          expect(failedReview.status).toBe(401);
          expect(failedReview.headers.get('x-request-id')).toBe(body.requestId);
          expect(JSON.parse(String(reviewInternalLog.mock.calls.at(-1)?.[0]))).toMatchObject({
            event:'http.request.rejected',status:401,requestId:body.requestId,
          });
        } finally {
          reviewBffLog.mockRestore();
          reviewInternalLog.mockRestore();
          process.env.INTERNAL_SERVICE_CREDENTIAL=validReviewCredential;
        }
        expect(JSON.stringify(await (await readSellerProfile(new NextRequest(`${values.WEB_ORIGIN}/api/seller/profile`,{
          headers:{Cookie:sellerCookie},
        }))).json())).not.toContain(privilegedCookie.value);
        const denied = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/login`, {
          method: 'POST', headers: { Origin: 'https://attacker.example' },
        }));
        await assertBrowserContract('/api/auth/login', 'post', denied);
        expect(denied.status).toBe(403);
        expect(denied.cookies.getAll()).toEqual([]);
        const deniedBody = await denied.json();
        expect(deniedBody).toEqual({ code: 'FORBIDDEN', message: 'Access is not permitted.',
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(denied.headers.get('x-request-id')).toBe(deniedBody.requestId);

        const validInternalCredential = process.env.INTERNAL_SERVICE_CREDENTIAL;
        process.env.INTERNAL_SERVICE_CREDENTIAL = randomBytes(32).toString('base64url');
        const bffLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const internalLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          const upstreamDenied = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/login`, {
            method: 'POST', headers: { Origin: values.WEB_ORIGIN },
          }));
          const failureBody = await upstreamDenied.json() as { requestId: string };
          expect(upstreamDenied.status).toBe(503);
          expect(upstreamDenied.headers.get('x-request-id')).toBe(failureBody.requestId);
          const logRecord = JSON.parse(String(bffLog.mock.calls.at(-1)?.[0]));
          expect(logRecord).toMatchObject({ level: 'error', event: 'bff.auth.request.failed',
            requestId: failureBody.requestId, stage: 'internal_identity', dependency: 'internal_identity',
            durationMs: expect.any(Number), status: 503, errorCode: 'SERVICE_UNAVAILABLE',
            upstreamStatus: 401 });
          const internalRecord = JSON.parse(String(internalLog.mock.calls.at(-1)?.[0]));
          expect(internalRecord).toMatchObject({ event: 'http.request.rejected', status: 401,
            requestId: failureBody.requestId });
          expect(String(bffLog.mock.calls.at(-1)?.[0])).not.toContain(process.env.INTERNAL_SERVICE_CREDENTIAL);
        } finally {
          bffLog.mockRestore();
          internalLog.mockRestore();
          process.env.INTERNAL_SERVICE_CREDENTIAL = validInternalCredential;
        }
        process.env.IDENTITY_MODE = 'production';
        const deployed = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/login`, {
          method: 'POST', headers: { Origin: values.WEB_ORIGIN },
        }));
        expect(deployed.status).toBe(503);
        expect(deployed.cookies.getAll()).toEqual([]);
        const unavailable = await deployed.json();
        expect(unavailable).toEqual({ code: 'SERVICE_UNAVAILABLE', message: 'Service is temporarily unavailable.',
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(deployed.headers.get('x-request-id')).toBe(unavailable.requestId);

        process.env.IDENTITY_MODE = 'local';
        await fixture.dataSource.query('DROP TABLE identity.sessions CASCADE');
        const sessionBffLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const sessionInternalLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        try {
          const unavailableSession = await readSession(new NextRequest(`${values.WEB_ORIGIN}/api/auth/session`, {
            headers: { Cookie: `auction-session-local=${sessionCookie.value}` },
          }));
          const unavailableBody = await unavailableSession.json() as { requestId: string };
          expect(unavailableSession.status).toBe(503);
          expect(unavailableSession.headers.get('x-request-id')).toBe(unavailableBody.requestId);
          const sessionBffRecord = JSON.parse(String(sessionBffLog.mock.calls.at(-1)?.[0]));
          expect(sessionBffRecord).toMatchObject({ level: 'error', event: 'bff.auth.request.failed',
            requestId: unavailableBody.requestId, stage: 'internal_identity', dependency: 'internal_identity',
            status: 503, errorCode: 'SERVICE_UNAVAILABLE', upstreamStatus: 500 });
          const sessionInternalRecord = JSON.parse(String(sessionInternalLog.mock.calls.at(-1)?.[0]));
          expect(sessionInternalRecord).toMatchObject({ event: 'http.request.failed',
            requestId: unavailableBody.requestId, status: 500 });
          expect(JSON.stringify([unavailableBody, sessionBffRecord, sessionInternalRecord]))
            .not.toMatch(/auction-session-local|fixture-refresh|relation .* does not exist/i);
        } finally {
          sessionBffLog.mockRestore();
          sessionInternalLog.mockRestore();
        }
      } finally { await app.close(); }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await fixture.dispose();
      await new Promise<void>(resolve => provider.close(() => resolve()));
    }
  }, 30000);
});
