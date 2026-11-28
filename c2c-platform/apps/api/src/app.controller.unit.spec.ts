import { AppController } from './app.controller';

describe('AppController', () => {
  it('returns the liveness response contract', () => {
    expect(new AppController().livez()).toEqual({ status: 'ok' });
  });
});
