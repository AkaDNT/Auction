import { randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { CreateUserSession } from './create-user-session';
import { ClaimRefreshLease } from './claim-refresh-lease';
import { CompleteRefreshLease } from './complete-refresh-lease';
import { ReadRefreshBundle } from './read-refresh-bundle';

describe('Refresh lease acquisition with production transactions', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { await dispose(); });
  it('fails closed for incomplete metadata and an abandoned refresh lease', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const uow = new TypeOrmUnitOfWork(db);
    await new CreateUserSession(uow, new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local'))
      .execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    const [{ id }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    const claim = new ClaimRefreshLease(uow);
    await expect(claim.execute(id, userId)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
    await db.query(`UPDATE identity.session_provider_tokens SET
      access_expires_at = clock_timestamp() - interval '1 minute',
      refresh_lease_token = $2, refresh_lease_until = clock_timestamp() - interval '1 second'
      WHERE session_id = $1`, [id, randomUUID()]);
    await expect(claim.execute(id, userId)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
  it('binds decrypted provider identity to the authoritative session owner identity', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    await db.query(`INSERT INTO identity.user_identities (id, user_id, provider, provider_subject)
      VALUES ($1, $2, 'fixture-provider', 'fixture-subject')`, [randomUUID(), userId]);
    const uow = new TypeOrmUnitOfWork(db);
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    const bundle = { schemaVersion: 1, provider: 'fixture-provider', subject: 'fixture-subject',
      accessToken: 'access', idToken: 'id', refreshToken: 'refresh' };
    await new CreateUserSession(uow, cipher).execute(userId, Buffer.from(JSON.stringify(bundle)), new Date(Date.now() + 86400000));
    const [{ id }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    const loader = new ReadRefreshBundle(uow, cipher);
    expect(await loader.execute(id, userId)).toEqual(bundle);
    await db.query("UPDATE identity.user_identities SET provider_subject = 'different' WHERE user_id = $1", [userId]);
    await expect(loader.execute(id, userId)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
    await expect(loader.execute(id, randomUUID())).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
  it('fences stale completion and never overwrites tokens after revocation', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const uow = new TypeOrmUnitOfWork(db);
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    await new CreateUserSession(uow, cipher).execute(userId, Buffer.from('old'), new Date(Date.now() + 86400000));
    const [{ id }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    await db.query(`UPDATE identity.session_provider_tokens SET access_expires_at = clock_timestamp() - interval '1 minute',
      refresh_expires_at = provider_expires_at WHERE session_id = $1`, [id]);
    const lease = await new ClaimRefreshLease(uow).execute(id, userId);
    expect(lease).not.toBeNull();
    const complete = new CompleteRefreshLease(uow, cipher);
    expect(await complete.execute(id, userId, { ...lease!, token: randomUUID() }, Buffer.from('bad'), new Date(Date.now() + 900000))).toBe(false);
    expect(await complete.execute(id, userId, lease!, Buffer.from('new'), new Date(Date.now() + 900000))).toBe(true);
    expect(await complete.execute(id, userId, lease!, Buffer.from('stale'), new Date(Date.now() + 900000))).toBe(false);
    await db.query(`UPDATE identity.session_provider_tokens SET access_expires_at = clock_timestamp() - interval '1 minute' WHERE session_id = $1`, [id]);
    const second = await new ClaimRefreshLease(uow).execute(id, userId);
    await db.query('UPDATE identity.sessions SET revoked_at = clock_timestamp() WHERE id = $1', [id]);
    expect(await complete.execute(id, userId, second!, Buffer.from('revived'), new Date(Date.now() + 900000))).toBe(false);
    const [row] = await db.query('SELECT encrypted_token_bundle, key_version, refresh_version::text AS version FROM identity.session_provider_tokens WHERE session_id = $1', [id]);
    expect(row.version).toBe('2');
    expect(await cipher.decrypt({ ciphertext: row.encrypted_token_bundle, keyVersion: row.key_version }, { userId, sessionId: id })).toEqual(Buffer.from('new'));
  });
  it('allows only one concurrent caller to claim a refresh lease', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const uow = new TypeOrmUnitOfWork(db);
    await new CreateUserSession(uow, new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local'))
      .execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    const [{ id }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    await db.query(`UPDATE identity.session_provider_tokens SET
      access_expires_at = clock_timestamp() - interval '1 minute',
      refresh_expires_at = provider_expires_at WHERE session_id = $1`, [id]);
    const command = new ClaimRefreshLease(uow);
    await db.query(`UPDATE identity.session_provider_tokens SET access_expires_at = clock_timestamp() + interval '15 minutes'
      WHERE session_id = $1`, [id]);
    expect(await command.execute(id, userId)).toBeNull();
    await db.query(`UPDATE identity.session_provider_tokens SET access_expires_at = clock_timestamp() - interval '1 minute'
      WHERE session_id = $1`, [id]);
    const results = await Promise.allSettled([command.execute(id, userId), command.execute(id, userId)]);
    const winners = results.filter(result => result.status === 'fulfilled');
    const waiting = results.filter(result => result.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject({ value: { version: '1' } });
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ reason: { code: 'SESSION_REFRESH_IN_PROGRESS' } });
    await db.query('UPDATE identity.sessions SET revoked_at = clock_timestamp() WHERE id = $1', [id]);
    await expect(command.execute(id, userId)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
});
