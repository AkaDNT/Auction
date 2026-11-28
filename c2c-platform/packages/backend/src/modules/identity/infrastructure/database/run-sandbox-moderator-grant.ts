import { randomUUID } from 'node:crypto';
import { createPostgresDataSource } from '../../../../infrastructure/database/database.config';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { GrantSandboxModerator, SANDBOX_MODERATOR_GRANT_CONFIRMATION } from '../../application/use-cases/grant-sandbox-moderator';
import { PostgresSandboxModeratorGrant } from './postgres-sandbox-moderator-grant';

export type SandboxModeratorGrantEnvironment = {
  databaseUrl: string;
  cognitoIssuer: string;
  operatorReference: string;
  reason: string;
};

export function assertSandboxModeratorGrantEnvironment(
  env: NodeJS.ProcessEnv,
): SandboxModeratorGrantEnvironment {
  if (env.IDENTITY_MODE !== 'sandbox' || env.NODE_ENV === 'production') {
    throw new Error('Sandbox moderator grant is restricted to the non-production sandbox runtime.');
  }
  if (env.SANDBOX_MODERATOR_GRANT_CONFIRMATION !== SANDBOX_MODERATOR_GRANT_CONFIRMATION) {
    throw new Error('Sandbox moderator grant confirmation is required.');
  }

  const databaseUrl = parseDatabaseUrl(env.DATABASE_URL);
  if (!new Set(['127.0.0.1', 'localhost', '::1']).has(databaseUrl.hostname.toLowerCase()) ||
      databaseUrl.pathname !== '/auction_test_local' || databaseUrl.search || databaseUrl.hash) {
    throw new Error('Sandbox moderator grant requires the isolated local T04 database.');
  }

  const cognitoIssuer = parseCognitoIssuer(env.COGNITO_ISSUER);
  const operatorReference = requiredText(env.SANDBOX_MODERATOR_GRANT_OPERATOR_REFERENCE);
  const reason = requiredText(env.SANDBOX_MODERATOR_GRANT_REASON);
  return { databaseUrl: databaseUrl.toString(), cognitoIssuer, operatorReference, reason };
}

export async function runSandboxModeratorGrant(env: NodeJS.ProcessEnv): Promise<'GRANTED' | 'ALREADY_GRANTED'> {
  const config = assertSandboxModeratorGrantEnvironment(env);
  const dataSource = createPostgresDataSource({ ...env, DATABASE_URL: config.databaseUrl });
  try {
    await dataSource.initialize();
    const command = new GrantSandboxModerator(
      new PostgresSandboxModeratorGrant(new TypeOrmUnitOfWork(dataSource)),
    );
    const result = await command.execute({
      operationId: randomUUID(),
      provider: config.cognitoIssuer,
      operatorReference: config.operatorReference,
      reason: config.reason,
      confirmation: SANDBOX_MODERATOR_GRANT_CONFIRMATION,
    });
    return result;
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
}

function parseDatabaseUrl(value: string | undefined): URL {
  if (!value) throw new Error('Sandbox moderator grant database configuration is invalid.');
  let url: URL;
  try { url = new URL(value); } catch {
    throw new Error('Sandbox moderator grant database configuration is invalid.');
  }
  if ((url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') ||
      !url.username || !url.hostname || url.password === '') {
    throw new Error('Sandbox moderator grant database configuration is invalid.');
  }
  return url;
}

function parseCognitoIssuer(value: string | undefined): string {
  if (!value) throw new Error('Sandbox moderator grant Cognito configuration is invalid.');
  let url: URL;
  try { url = new URL(value); } catch {
    throw new Error('Sandbox moderator grant Cognito configuration is invalid.');
  }
  if (url.protocol !== 'https:' || url.hostname !== 'cognito-idp.ap-southeast-1.amazonaws.com' ||
      !/^\/ap-southeast-1_[A-Za-z0-9]+$/.test(url.pathname) || url.username || url.password || url.search || url.hash) {
    throw new Error('Sandbox moderator grant Cognito configuration is invalid.');
  }
  return url.href.replace(/\/$/, '');
}

function requiredText(value: string | undefined): string {
  const normalized = value?.trim();
  if (!normalized || normalized.length > 500) {
    throw new Error('Sandbox moderator grant operator provenance is invalid.');
  }
  return normalized;
}

if (require.main === module) {
  runSandboxModeratorGrant(process.env).then((result) => {
    process.stdout.write(result === 'GRANTED'
      ? 'Sandbox MODERATOR role granted and audited for the sole active verified Cognito identity.\n'
      : 'The sole active verified Cognito identity already has reviewer access; no change made.\n');
  }).catch(() => {
    process.stderr.write('Sandbox moderator grant did not complete; no target identity details were printed.\n');
    process.exitCode = 1;
  });
}
