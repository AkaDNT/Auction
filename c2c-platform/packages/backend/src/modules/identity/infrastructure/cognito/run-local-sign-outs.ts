import { createPostgresDataSource } from '../../../../infrastructure/database/database.config';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createLocalSignOutDispatcher } from './create-local-login-callback';
import { IdentityTokenCipherProvider } from '../crypto/identity-token-cipher.provider';
import { setTimeout as delay } from 'node:timers/promises';
import { createIdentityAwsCredentialsProvider } from '../../../../infrastructure/aws/identity-aws-credentials';

export async function runLocalSignOuts(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{ examined: number; completed: number }> {
  if (env.IDENTITY_MODE !== 'local' && env.IDENTITY_MODE !== 'sandbox') throw new Error('Identity sign-out dispatch is disabled.');
  const source = createPostgresDataSource(env);
  const credentials = env.IDENTITY_MODE === 'sandbox'
    ? createIdentityAwsCredentialsProvider(env.IDENTITY_AWS_PROFILE ?? '', env.IDENTITY_AWS_MFA_SERIAL ?? '') : undefined;
  const cipher = new IdentityTokenCipherProvider(env, credentials);
  const composition = createLocalSignOutDispatcher(new TypeOrmUnitOfWork(source), env, cipher, env.IDENTITY_MODE, credentials);
  try {
    await source.initialize();
    const total = { examined: 0, completed: 0 };
    do {
      if (signal?.aborted) break;
      const batch = await composition.dispatcher.execute(20, signal);
      total.examined += batch.examined;
      total.completed += batch.completed;
      if (!signal || signal.aborted) break;
      try { await delay(1000, undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
    } while (!signal?.aborted);
    return total;
  } finally {
    composition.close();
    await cipher.onApplicationShutdown();
    if (source.isInitialized) await source.destroy();
  }
}

if (require.main === module) {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  const watch = process.argv.length === 3 && process.argv[2] === '--watch';
  if (watch) { process.once('SIGINT', stop); process.once('SIGTERM', stop); }
  const run = process.argv.length === 2 || watch
    ? runLocalSignOuts(process.env, watch ? shutdown.signal : undefined)
    : Promise.reject(new Error('Unsupported sign-out dispatch arguments.'));
  run.then(result => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }).catch(() => {
    process.stderr.write('Local sign-out dispatch failed. Check configuration and durable operation status.\n');
    process.exitCode = 1;
  }).finally(() => {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  });
}
