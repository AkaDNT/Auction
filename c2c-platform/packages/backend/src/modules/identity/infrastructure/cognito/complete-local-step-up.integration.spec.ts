import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { CreateUserSession } from '../database/create-user-session';
import { StoreStepUpAttempt } from '../database/store-step-up-attempt';
import { ConsumeStepUpAttempt } from '../database/consume-step-up-attempt';
import { ActivatePrivilegedSession } from '../database/activate-privileged-session';
import { CognitoRefreshClient } from './cognito-refresh-client';
import { CognitoTokenVerifier } from './cognito-token-verifier';
import { CompleteLocalStepUp } from './complete-local-step-up';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { LocalLoginModule } from './local-login.module';
import { ReadActiveSession } from '../database/read-active-session';
import { StartLocalStepUp } from './start-local-step-up';

describe('Signed local step-up callback production composition', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let server: Server;
  let base: string;
  let cipher: LocalTokenCipher;
  let service: CompleteLocalStepUp;
  let nonce: string;
  let expectedVerifier: string;
  let subject: string;
  let evidence: Record<string, unknown>;
  let exchanges = 0;
  const issuer = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture';
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const localKey = randomBytes(32);
  function jwt(claims: Record<string, unknown>) {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iss: issuer, sub: subject, exp: Math.floor(Date.now()/1000)+900, ...claims })).toString('base64url');
    const value = `${header}.${payload}`;
    return `${value}.${sign('RSA-SHA256', Buffer.from(value), keys.privateKey).toString('base64url')}`;
  }
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    cipher = new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local');
    server = createServer(async (request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/jwks') {
        response.end(JSON.stringify({ keys: [{...keys.publicKey.export({format:'jwk'}),kid:'fixture',alg:'RS256',use:'sig'}] })); return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      exchanges += 1;
      if (form.get('code_verifier') !== expectedVerifier || form.get('grant_type') !== 'authorization_code') {
        response.writeHead(400).end('{}'); return;
      }
      response.end(JSON.stringify({ token_type:'Bearer',refresh_token:'signed-step-up-fixture',
        access_token:jwt({token_use:'access',client_id:'fixtureclient',scope:'openid'}),
        id_token:jwt({token_use:'id',aud:'fixtureclient',email_verified:true,nonce,...evidence}) }));
    });
    await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const uow = new TypeOrmUnitOfWork(db);
    service = new CompleteLocalStepUp(new ConsumeStepUpAttempt(uow),cipher,
      new CognitoRefreshClient(`${base}/oauth2/token`,'fixtureclient','local'),
      new CognitoTokenVerifier({issuer,clientId:'fixtureclient',jwksUri:`${base}/jwks`,requiredScopes:['openid'],deploymentMode:'local'}),
      new ActivatePrivilegedSession(uow,cipher,'local'),'http://localhost:3000/api/auth/step-up/callback',new ReadActiveSession(uow));
  });
  afterAll(async () => { if(server) await new Promise<void>(resolve=>server.close(()=>resolve())); await dispose(); });
  async function fixture(permission = true) {
    const [{ now_seconds: databaseTimeSeconds }] = await db.query(
      'SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS now_seconds',
    ) as Array<{ now_seconds: string }>;
    subject=randomUUID(); exchanges=0;
    evidence={amr:['mfa'],auth_time:Number(databaseTimeSeconds)};
    const userId=randomUUID();
    await db.query('INSERT INTO identity.users(id,email_verified) VALUES($1,true)',[userId]);
    await db.query('INSERT INTO identity.user_identities(id,user_id,provider,provider_subject) VALUES($1,$2,$3,$4)',[randomUUID(),userId,issuer,subject]);
    if(permission) await db.query("INSERT INTO identity.role_grants(user_id,role_code) VALUES($1,'MODERATOR')",[userId]);
    const uow=new TypeOrmUnitOfWork(db);
    const csrf=randomBytes(32).toString('base64url');
    const credential=await new CreateUserSession(uow,cipher).execute(userId,Buffer.from('old fixture'),new Date(Date.now()+86400000),undefined,undefined,csrf);
    const binding=randomBytes(32).toString('base64url');
    const attempt=await new StoreStepUpAttempt(uow,cipher,'http://localhost:3000').execute(credential,'http://localhost:3000',csrf,binding);
    nonce=attempt.nonce; expectedVerifier=attempt.verifier;
    return {userId,credential,binding,attempt,csrf};
  }
  it('verifies signed nonce/MFA and PKCE before atomically activating, then rejects replay before another exchange',async()=>{
    const f=await fixture();
    const result=await service.execute(f.attempt.state,f.binding,f.credential,'fixture-code');
    const [row]=await db.query('SELECT session_kind FROM identity.sessions WHERE credential_hash=$1',[createHash('sha256').update(result.credential).digest('hex')]);
    expect(row.session_kind).toBe('PRIVILEGED');
    expect(exchanges).toBe(1);
    await expect(service.execute(f.attempt.state,f.binding,f.credential,'fixture-code')).rejects.toMatchObject({code:'INVALID_LOGIN_ATTEMPT'});
    expect(exchanges).toBe(1);
  });
  it('persists a sandbox step-up attempt and requests the Cognito loa:4 level with a five-minute max age',async()=>{
    const f=await fixture();
    const uow=new TypeOrmUnitOfWork(db);
    const start=new StartLocalStepUp(new StoreStepUpAttempt(uow,cipher,'http://localhost:3000'),
      'https://auction-c2c-sandbox-955075461109.auth.ap-southeast-1.amazoncognito.com/oauth2/token',
      'fixtureclient','http://localhost:3000/api/auth/step-up/callback','sandbox');
    const result=await start.execute(f.credential,'http://localhost:3000',f.csrf,f.binding);
    const authorization=new URL(result.authorizationUrl);
    expect(authorization.origin).toBe('https://auction-c2c-sandbox-955075461109.auth.ap-southeast-1.amazoncognito.com');
    expect(authorization.pathname).toBe('/oauth2/authorize');
    expect(authorization.searchParams.get('acr_values')).toBe('urn:cognito:loa:4');
    expect(authorization.searchParams.get('max_age')).toBe('300');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorization.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/auth/step-up/callback');
    expect(authorization.searchParams.get('scope')).toBe('openid email aws.cognito.signin.user.admin');
    expect(authorization.searchParams.get('prompt')).toBeNull();
    expect(result.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it.each(['missing MFA','wrong nonce','wrong subject','stale evidence','no DB permission'])('never activates %s',async failure=>{
    const f=await fixture(failure!=='no DB permission');
    if(failure==='missing MFA') evidence.amr=['pwd'];
    if(failure==='wrong nonce') nonce='wrong-nonce';
    if(failure==='wrong subject') subject=randomUUID();
    if(failure==='stale evidence') evidence.auth_time=Math.floor(Date.now()/1000)-301;
    if(failure==='no DB permission') evidence['cognito:groups']=['ADMIN'];
    await expect(service.execute(f.attempt.state,f.binding,f.credential,'fixture-code')).rejects.toMatchObject({
      code:failure==='missing MFA'||failure==='wrong nonce'?'INVALID_IDENTITY_TOKEN':'INVALID_SESSION' });
    expect(await db.query("SELECT count(*)::int AS count FROM identity.sessions WHERE user_id=$1 AND session_kind='PRIVILEGED'",[f.userId])).toEqual([{count:0}]);
    expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions WHERE user_id=$1 AND revoked_at IS NULL',[f.userId])).toEqual([{count:1}]);
  });
  it('registers the guarded internal callback with actual production factories and returns a usable privileged session',async()=>{
    const f=await fixture();
    const env={DATABASE_URL:(db.options as {url:string}).url,IDENTITY_MODE:'local',IDENTITY_LOCAL_KEY:localKey.toString('base64'),
      INTERNAL_SERVICE_CREDENTIAL:randomBytes(32).toString('base64url'),COGNITO_ISSUER:issuer,COGNITO_CLIENT_ID:'fixtureclient',
      COGNITO_JWKS_URI:`${base}/jwks`,COGNITO_TOKEN_ENDPOINT:`${base}/oauth2/token`,COGNITO_REDIRECT_URI:'http://localhost:3000/api/auth/callback'};
    const previous=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
    Object.assign(process.env,env);
    try {
      const module=await Test.createTestingModule({imports:[LocalLoginModule]}).compile();
      const app=module.createNestApplication();
      try {
        await app.init();
        const startBody={credential:f.credential,csrfToken:f.csrf,origin:'http://localhost:3000',binding:f.binding};
        await request(app.getHttpServer()).post('/internal/identity/step-up/attempts').send(startBody).expect(401);
        await request(app.getHttpServer()).post('/internal/identity/step-up/attempts')
          .set('x-internal-service-credential',env.INTERNAL_SERVICE_CREDENTIAL).send({...startBody,origin:'https://attacker.test'}).expect(403);
        const started=await request(app.getHttpServer()).post('/internal/identity/step-up/attempts')
          .set('x-internal-service-credential',env.INTERNAL_SERVICE_CREDENTIAL).send(startBody).expect(201).expect('Cache-Control','no-store');
        expect(Object.keys(started.body).sort()).toEqual(['authorizationUrl','state']);
        const authorize=new URL(started.body.authorizationUrl);
        expect(authorize.origin+authorize.pathname).toBe(`${base}/oauth2/authorize`);
        expect(authorize.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/auth/step-up/callback');
        expect(authorize.searchParams.get('prompt')).toBe('login');
        expect(authorize.searchParams.get('max_age')).toBe('0');
        nonce=authorize.searchParams.get('nonce')!;
        const [stored]=await db.query('SELECT id,encrypted_payload,key_version FROM identity.login_attempts WHERE state_hash=$1',
          [createHash('sha256').update(started.body.state).digest('hex')]);
        const secrets=JSON.parse((await cipher.decrypt({ciphertext:stored.encrypted_payload,keyVersion:stored.key_version},
          {purpose:'login-attempt',attemptId:stored.id,bindingHash:createHash('sha256').update(f.binding).digest('hex')})).toString());
        expectedVerifier=secrets.verifier;
        expect(createHash('sha256').update(expectedVerifier).digest('base64url')).toBe(authorize.searchParams.get('code_challenge'));
        const body={state:started.body.state,binding:f.binding,credential:f.credential,code:'fixture-code'};
        await request(app.getHttpServer()).post('/internal/identity/step-up/callback').send(body).expect(401);
        await request(app.getHttpServer()).post('/internal/identity/step-up/callback')
          .set('x-internal-service-credential',env.INTERNAL_SERVICE_CREDENTIAL).send({...body,mfa:true}).expect(400);
        expect(exchanges).toBe(0);
        const activated=await request(app.getHttpServer()).post('/internal/identity/step-up/callback')
          .set('x-internal-service-credential',env.INTERNAL_SERVICE_CREDENTIAL).send(body).expect(201).expect('Cache-Control','no-store');
        expect(Object.keys(activated.body).sort()).toEqual(['absoluteExpiresAt','credential','csrfToken']);
        expect(new Date(activated.body.absoluteExpiresAt).toISOString()).toBe(activated.body.absoluteExpiresAt);
        const session=await request(app.getHttpServer()).post('/internal/identity/session')
          .set('x-internal-service-credential',env.INTERNAL_SERVICE_CREDENTIAL).send({credential:activated.body.credential}).expect(200);
        expect(session.body).toMatchObject({userId:f.userId,sessionKind:'PRIVILEGED',
          permissions:['listing.review','seller.review']});
        expect(session.body.absoluteExpiresAt).toBe(activated.body.absoluteExpiresAt);
        await request(app.getHttpServer()).post('/internal/identity/step-up/callback')
          .set('x-internal-service-credential',env.INTERNAL_SERVICE_CREDENTIAL).send(body).expect(401);
        expect(exchanges).toBe(1);
      } finally {await app.close();}
    } finally {
      for(const [key,value] of Object.entries(previous)) {if(value===undefined) delete process.env[key];else process.env[key]=value;}
    }
  });
});
