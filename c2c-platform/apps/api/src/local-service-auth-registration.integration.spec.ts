import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { LocalServiceAuthModule, LocalServiceAuth, LocalServiceGuard } from '@repo/backend';
import { Controller, Get, UseGuards } from '@nestjs/common';
import request from 'supertest';

@Controller('service-contract-fixture')
@UseGuards(LocalServiceGuard)
class ServiceContractFixtureController {
  @Get()
  read() { return { authorized: true }; }
}

describe('Local service auth production registration', () => {
  const previousCredential = process.env.INTERNAL_SERVICE_CREDENTIAL;
  const previousMode = process.env.IDENTITY_MODE;
  afterEach(() => {
    if (previousCredential === undefined) delete process.env.INTERNAL_SERVICE_CREDENTIAL;
    else process.env.INTERNAL_SERVICE_CREDENTIAL = previousCredential;
    if (previousMode === undefined) delete process.env.IDENTITY_MODE;
    else process.env.IDENTITY_MODE = previousMode;
  });
  it('registers the real auth provider and guard', async () => {
    const credential = randomBytes(32).toString('base64url');
    process.env.INTERNAL_SERVICE_CREDENTIAL = credential;
    process.env.IDENTITY_MODE = 'local';
    const module = await Test.createTestingModule({ imports: [LocalServiceAuthModule] }).compile();
    try {
      expect(module.get(LocalServiceGuard)).toBeInstanceOf(LocalServiceGuard);
      expect(() => module.get(LocalServiceAuth).assertAuthorized(credential)).not.toThrow();
    } finally { await module.close(); }
  });
  it('rejects missing service credentials during composition', async () => {
    delete process.env.INTERNAL_SERVICE_CREDENTIAL;
    process.env.IDENTITY_MODE = 'local';
    await expect(Test.createTestingModule({ imports: [LocalServiceAuthModule] }).compile())
      .rejects.toThrow('Local service authentication configuration is invalid.');
  });
  it('enforces the registered guard through the real Nest HTTP pipeline', async () => {
    const credential = randomBytes(32).toString('base64url');
    process.env.INTERNAL_SERVICE_CREDENTIAL = credential;
    process.env.IDENTITY_MODE = 'local';
    const module = await Test.createTestingModule({
      imports: [LocalServiceAuthModule], controllers: [ServiceContractFixtureController],
    }).compile();
    const app = module.createNestApplication();
    try {
      await app.init();
      await request(app.getHttpServer()).get('/service-contract-fixture').expect(401);
      await request(app.getHttpServer()).get('/service-contract-fixture')
        .set('x-internal-service-credential', 'wrong').expect(401);
      await request(app.getHttpServer()).get('/service-contract-fixture')
        .set('x-internal-service-credential', credential).expect(200).expect({ authorized: true });
    } finally { await app.close(); }
  });
});
