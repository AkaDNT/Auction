import { createPostgresDataSource } from '../../../../infrastructure/database/database.config';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { BootstrapAdministrator, type BootstrapAdministratorRequest } from './bootstrap-administrator';
import { assertBootstrapAllowlist } from './bootstrap-allowlist';

export async function runAdministratorBootstrap(
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const request = parseRequest(env.BOOTSTRAP_REQUEST);
  assertBootstrapAllowlist(request, env.BOOTSTRAP_ALLOWLIST);
  const dataSource = createPostgresDataSource(env);
  try {
    await dataSource.initialize();
    await new BootstrapAdministrator(new TypeOrmUnitOfWork(dataSource)).execute(request);
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
}

function parseRequest(value: string | undefined): BootstrapAdministratorRequest {
  let parsed: unknown;
  try { parsed = JSON.parse(value ?? 'null'); } catch {
    throw new Error('Bootstrap request is invalid.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Bootstrap request is invalid.');
  }
  const request = parsed as Record<string, unknown>;
  const fields = ['operationId', 'userId', 'provider', 'subject', 'operatorReference', 'reason', 'confirmation'];
  if (fields.some((field) => typeof request[field] !== 'string' || !String(request[field]).trim())) {
    throw new Error('Bootstrap request is invalid.');
  }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuid.test(String(request.operationId)) || !uuid.test(String(request.userId))) {
    throw new Error('Bootstrap request is invalid.');
  }
  return request as BootstrapAdministratorRequest;
}

if (require.main === module) {
  runAdministratorBootstrap(process.env).catch(() => {
    // Never print DB credentials, raw request, provider subject or unexpected SDK errors.
    process.stderr.write('Administrator bootstrap failed. Check configuration and operator access.\n');
    process.exitCode = 1;
  });
}
