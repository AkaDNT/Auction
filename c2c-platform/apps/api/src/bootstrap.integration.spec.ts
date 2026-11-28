import { DataSource } from 'typeorm';

import { bootstrap } from './main';

describe('production API bootstrap', () => {
  it('opens the real application and closes its database pool', async () => {
    const previousPort = process.env.API_PORT;
    process.env.API_PORT = '0';
    try {
      const app = await bootstrap();
      const dataSource = app.get(DataSource);
      try {
        expect(dataSource.isInitialized).toBe(true);
      } finally {
        await app.close();
      }
      expect(dataSource.isInitialized).toBe(false);
    } finally {
      if (previousPort === undefined) delete process.env.API_PORT;
      else process.env.API_PORT = previousPort;
    }
  });
});
