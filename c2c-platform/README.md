# Auction C2C Vietnam

This workspace is the C2C redesign of Auction Hub. Run workspace commands from this directory. It has its own Node version, npm lockfile, migrations, contracts and Docker build context.

| Area | Entry point |
|---|---|
| Web and browser API | [Next.js application](apps/web) |
| Public and internal API | [NestJS API](apps/api) |
| Media receipt processing | [Worker](apps/worker) |
| Identity, seller eligibility, listing and moderation | [Backend modules](packages/backend/src/modules) |
| REST and event contracts | [Contracts](packages/contracts) |
| AWS Cognito, media and access infrastructure | [CDK](infra/cdk) |

## Local verification

Use the Node version pinned in [.nvmrc](.nvmrc), install with `npm ci`, and run `npm run lint`, `npm run lint:contracts`, `npm run typecheck`, `npm run test:unit` and `npm run build`.

For the integration suite, start the disposable PostgreSQL service defined in [local Compose](infra/docker-compose-local.yml). Set `TEST_DATABASE_URL` in your shell to that service's loopback connection string, then run `npm run test:integration`. For development, supply `DATABASE_URL` and process-specific settings through the shell or a local ignored environment file. Apply the backend migrations before starting the application. Configure identity and storage settings for the workflows you intend to run.

The [standalone CI workflow](.github/workflows/ci.yml) documents the checks for this workspace. GitHub discovers workflows at the repository root. In this combined repository, this nested workflow is a reference.

## Current implementation

The snapshot includes Cognito sessions and MFA step-up, seller eligibility, private listing media, review and suspension, and authoritative public listing reads. The realtime auction room, bidding and settlement demo are in [Auction Hub](../README.md).


## Remaining launch work

- Implement the C2C bidding and closing flow, including PostgreSQL concurrency, retry and deadline handling.
- Complete listing search, buyer–seller contact handoff, and verified billing for seller platform services.
- Verify the complete seller-to-moderator workflow and cloud integrations in a configured environment.
- Exercise deployment, monitoring, database restore and release rollback before a controlled beta.
