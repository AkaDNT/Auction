import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../packages/backend/src/infrastructure/database/migration-runner';
import { InternalAppModule } from './internal-app.module';

const { load }=createRequire(__filename)('js-yaml') as {load(source:string):unknown};
type InternalContract={
  paths:Record<string,Record<'post',{responses:Record<string,{$ref?:string}>}>>;
  components:{responses:{SafeError:{content:{'application/json':{schema:{
    required:string[];additionalProperties:boolean;
    properties:Record<string,{type:string;enum?:string[]}>;
  }}}}}};
};

describe('Seller internal runtime registration',()=>{
  it('registers guarded seller routes and their safe error contract in the production module graph',async()=>{
    const fixture=await createDisposableTestDatabase();
    await runMigrationsWithAdvisoryLock(fixture.dataSource);
    const serviceCredential=randomBytes(32).toString('base64url');
    const values={DATABASE_URL:(fixture.dataSource.options as {url:string}).url,
      INTERNAL_SERVICE_CREDENTIAL:serviceCredential,IDENTITY_MODE:'local',
      IDENTITY_LOCAL_KEY:randomBytes(32).toString('base64'),
      COGNITO_ISSUER:'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture',
      COGNITO_CLIENT_ID:'fixture',COGNITO_JWKS_URI:'http://127.0.0.1:9999/jwks',
      COGNITO_TOKEN_ENDPOINT:'http://127.0.0.1:9999/oauth2/token',
      COGNITO_REDIRECT_URI:'http://localhost:3000/api/auth/callback'};
    const previous=Object.fromEntries(Object.keys(values).map(key=>[key,process.env[key]]));
    Object.assign(process.env,values);
    try {
      const module=await Test.createTestingModule({imports:[InternalAppModule]}).compile();
      const app=module.createNestApplication();
      try {
        await app.init();
        const unauthorized=await request(app.getHttpServer()).post('/internal/seller/profile/read')
          .send({credential:randomBytes(32).toString('base64url')}).expect(401);
        const malformed=await request(app.getHttpServer()).post('/internal/seller/profile/submit')
          .set('x-internal-service-credential',serviceCredential).send({injectedUserId:randomUUID()}).expect(400);
        const invalidPath=await request(app.getHttpServer()).post('/internal/seller/profiles/not-a-uuid/review')
          .set('x-internal-service-credential',serviceCredential).send({}).expect(400);
        const invalidActivity=await request(app.getHttpServer()).post('/internal/identity/session/activity')
          .set('x-internal-service-credential',serviceCredential).send({source:'POLL'}).expect(400);
        const malformedListingRead=await request(app.getHttpServer()).post('/internal/seller/listings/read')
          .set('x-internal-service-credential',serviceCredential).send({credential:'x'.repeat(43),unexpected:true}).expect(400);
        const malformedListingCreate=await request(app.getHttpServer()).post('/internal/seller/listings/create')
          .set('x-internal-service-credential',serviceCredential).send({credential:'x'.repeat(43),unexpected:true}).expect(400);
        const malformedListingEdit=await request(app.getHttpServer()).post(`/internal/seller/listings/${randomUUID()}/edit`)
          .set('x-internal-service-credential',serviceCredential).send({credential:'x'.repeat(43),unexpected:true}).expect(400);
        const contract=load(readFileSync(join(__dirname,'../../../packages/contracts/internal-openapi.yaml'),'utf8')) as InternalContract;
        for(const [path,status,response] of [
          ['/internal/seller/profile/read','401',unauthorized],
          ['/internal/seller/profile/submit','400',malformed],
          ['/internal/seller/profiles/{sellerId}/review','400',invalidPath],
          ['/internal/seller/listings/read','400',malformedListingRead],
          ['/internal/seller/listings/create','400',malformedListingCreate],
          ['/internal/seller/listings/{listingId}/edit','400',malformedListingEdit],
          ['/internal/identity/session/activity','400',invalidActivity],
        ] as const){
          expect(contract.paths[path]).toBeDefined();
          expect(contract.paths[path].post.responses[status]).toEqual({$ref:'#/components/responses/SafeError'});
          const schema=contract.components.responses.SafeError.content['application/json'].schema;
          expect(schema.additionalProperties).toBe(false);
          expect(Object.keys(response.body).sort()).toEqual([...schema.required].sort());
          expect(schema.properties.code.enum).toContain(response.body.code);
          expect(response.headers['cache-control']).toBe('no-store');
          expect(response.headers['x-request-id']).toBe(response.body.requestId);
        }
      } finally {await app.close();}
    } finally {
      for(const [key,value] of Object.entries(previous)){
        if(value===undefined) delete process.env[key]; else process.env[key]=value;
      }
      await fixture.dispose();
    }
  });
});
