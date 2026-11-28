import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { InternalAppModule } from './internal-app.module';
import { internalListenerConfig } from './internal-listener.config';
import { assertSandboxProviderConfig } from '../../../packages/backend/src/modules/identity/infrastructure/cognito/sandbox-provider-config';
import { assertIdentityTokenCipherConfig } from '../../../packages/backend/src/modules/identity/infrastructure/crypto/identity-token-cipher.provider';
import { LocalServiceAuth } from '../../../packages/backend/src/modules/identity/infrastructure/local-service-auth';
import { DatabaseReadinessService } from '@repo/backend';

function validateInternalRuntimeConfig(environment: NodeJS.ProcessEnv): { host: string; port: number } {
  const listener = internalListenerConfig(environment);
  const mode = environment.IDENTITY_MODE;
  // Construct the same pure policy validator used by the runtime provider before Nest
  // initializes DatabaseModule or any other external resource.
  new LocalServiceAuth(environment.INTERNAL_SERVICE_CREDENTIAL, mode ?? '');
  assertIdentityTokenCipherConfig(environment);
  if (mode === 'sandbox') assertSandboxProviderConfig(environment);
  return listener;
}

export async function bootstrapInternal(): Promise<INestApplication> {
  const config = validateInternalRuntimeConfig(process.env);
  const app = await NestFactory.create(InternalAppModule, { abortOnError: false });
  try {
    app.enableShutdownHooks();
    await app.init();
    await app.get(DatabaseReadinessService).assertIdentitySchemaReady();
    await app.listen(config.port, config.host);
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

if (require.main === module) void bootstrapInternal();
