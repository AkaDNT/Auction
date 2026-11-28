import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from './app.module';

describe('API foundation integration', () => {
  let moduleRef: TestingModule;
  let app: INestApplication;
  const previousDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  it('routes GET /livez through the Nest application without business infrastructure', async () => {
    await request(app.getHttpServer())
      .get('/livez')
      .expect(200)
      .expect({ status: 'ok' });
  });

  it('routes GET /readyz through production database wiring', async () => {
    await request(app.getHttpServer())
      .get('/readyz')
      .expect(200)
      .expect({ status: 'ready' });
  });

  it('does not expose the internal identity callback on the public application', async () => {
    await request(app.getHttpServer()).post('/internal/identity/callback').send({}).expect(404);
    await request(app.getHttpServer()).post('/internal/identity/step-up/callback').send({}).expect(404);
    await request(app.getHttpServer()).post('/internal/identity/step-up/attempts').send({}).expect(404);
    await request(app.getHttpServer()).post('/internal/seller/profile/submit').send({}).expect(404);
  });

  it('reports unavailable when the production DataSource is down and recovers after reconnect', async () => {
    const dataSource = moduleRef.get(DataSource);
    await dataSource.destroy();

    await request(app.getHttpServer())
      .get('/readyz')
      .expect(503)
      .expect({ status: 'unavailable' });

    await dataSource.initialize();
    await request(app.getHttpServer())
      .get('/readyz')
      .expect(200)
      .expect({ status: 'ready' });
  });
});
