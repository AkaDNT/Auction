import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from './app.module';

const { load } = createRequire(__filename)('js-yaml') as {
  load: (source: string) => unknown;
};

type HealthContract = {
  openapi: string;
  paths: {
    '/livez': {
      get: {
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: { status: { const: string; type: string } };
                  required: string[];
                  type: string;
                };
              };
            };
          };
        };
      };
    };
    '/readyz': {
      get: {
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: { status: { const: string; type: string } };
                  required: string[];
                  type: string;
                };
              };
            };
          };
        };
      };
    };
  };
};

describe('Health HTTP contract', () => {
  let moduleRef: TestingModule;
  let app: INestApplication;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('keeps the canonical OpenAPI contract in parity with the production Nest route', async () => {
    const contractPath = join(__dirname, '../../../packages/contracts/openapi.yaml');
    const contract = load(readFileSync(contractPath, 'utf8')) as HealthContract;
    const responseContract = contract.paths['/livez'].get.responses['200'];
    const response = await request(app.getHttpServer()).get('/livez');

    expect(contract.openapi).toMatch(/^3\.1\./);
    expect(responseContract.content['application/json'].schema).toEqual({
      type: 'object',
      required: ['status'],
      properties: { status: { type: 'string', const: 'ok' } },
      additionalProperties: false,
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('keeps readiness contract in parity with the production database route', async () => {
    const contractPath = join(__dirname, '../../../packages/contracts/openapi.yaml');
    const contract = load(readFileSync(contractPath, 'utf8')) as HealthContract;
    const responseContract = contract.paths['/readyz'].get.responses['200'];
    const response = await request(app.getHttpServer()).get('/readyz');

    expect(responseContract.content['application/json'].schema).toEqual({
      type: 'object',
      required: ['status'],
      properties: { status: { type: 'string', const: 'ready' } },
      additionalProperties: false,
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ready' });
  });

  it('does not register an undocumented health alias', async () => {
    await request(app.getHttpServer()).get('/health').expect(404);
  });
});
