import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { ConsumeLoginAttempt } from './consume-login-attempt';
import { StoreLoginAttempt } from './store-login-attempt';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { ResolveLoginAttempt } from './resolve-login-attempt';

describe('Login attempt one-time persistence', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { await dispose(); });
  it('rejects an attempt whose expiry is moved into the past while consume waits on its row lock', async () => {
    const state = randomBytes(32).toString('base64url');
    const binding = randomBytes(32).toString('base64url');
    const id = randomUUID();
    await db.query(`INSERT INTO identity.login_attempts
      (id,state_hash,binding_hash,encrypted_payload,key_version) VALUES ($1,$2,$3,$4,1)`,
    [id, createHash('sha256').update(state).digest('hex'), createHash('sha256').update(binding).digest('hex'), Buffer.from('fixture')]);
    const blocker = db.createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    try {
      await blocker.query('SELECT id FROM identity.login_attempts WHERE id = $1 FOR UPDATE', [id]);
      const pending = new ConsumeLoginAttempt(new TypeOrmUnitOfWork(db)).execute(state, binding);
      let observedBlocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [{ blocked }] = await db.query(`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
        ) AS blocked`);
        if (blocked) { observedBlocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (!observedBlocked) {
        await blocker.rollbackTransaction();
        await pending;
        throw new Error('Consume did not reach the expected row-lock wait.');
      }
      await blocker.query(`UPDATE identity.login_attempts SET created_at = clock_timestamp() - interval '10 minutes',
        expires_at = clock_timestamp() - interval '5 minutes' WHERE id = $1`, [id]);
      await blocker.commitTransaction();
      expect(await pending).toBeNull();
    } finally {
      if (blocker.isTransactionActive) await blocker.rollbackTransaction();
      await blocker.release();
    }
  });
  it('rejects an authenticated ciphertext with invalid payload and burns the attempt', async () => {
    const binding = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const attemptId = randomUUID();
    const bindingHash = createHash('sha256').update(binding).digest('hex');
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    const encrypted = await cipher.encrypt(Buffer.from(JSON.stringify({ schemaVersion: 2, nonce: 'bad', verifier: 'bad' })),
      { purpose: 'login-attempt', attemptId, bindingHash });
    await db.query(`INSERT INTO identity.login_attempts
      (id, state_hash, binding_hash, encrypted_payload, key_version) VALUES ($1,$2,$3,$4,$5)`,
    [attemptId, createHash('sha256').update(state).digest('hex'), bindingHash, encrypted.ciphertext, encrypted.keyVersion]);
    const resolver = new ResolveLoginAttempt(new ConsumeLoginAttempt(new TypeOrmUnitOfWork(db)), cipher);
    await expect(resolver.execute(state, binding)).rejects.toThrow('Login attempt payload is invalid.');
    await expect(resolver.execute(state, binding)).rejects.toThrow('Login attempt is invalid or expired.');
  });
  it('resolves only the consumed and decrypted server-owned callback attempt', async () => {
    const binding = randomBytes(32).toString('base64url');
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    const uow = new TypeOrmUnitOfWork(db);
    const attempt = await new StoreLoginAttempt(uow, cipher).execute(binding);
    const resolver = new ResolveLoginAttempt(new ConsumeLoginAttempt(uow), cipher);
    const resolved = await resolver.execute(attempt.state, binding);
    expect(resolved).toMatchObject({ nonce: attempt.nonce, verifier: attempt.verifier });
    expect(resolved.attemptId).toMatch(/^[0-9a-f-]{36}$/);
    await expect(resolver.execute(attempt.state, binding)).rejects.toThrow('Login attempt is invalid or expired.');
  });
  it('isolates concurrent tab attempts and rejects expired attempts', async () => {
    const binding = randomBytes(32).toString('base64url');
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    const uow = new TypeOrmUnitOfWork(db);
    const creator = new StoreLoginAttempt(uow, cipher);
    const consumer = new ConsumeLoginAttempt(uow);
    const [first, second] = await Promise.all([creator.execute(binding), creator.execute(binding)]);
    expect(first.state).not.toBe(second.state);
    expect(await consumer.execute(first.state, binding)).not.toBeNull();
    expect(await consumer.execute(second.state, binding)).not.toBeNull();
    const expired = await creator.execute(binding);
    await db.query(`UPDATE identity.login_attempts SET
      created_at = clock_timestamp() - interval '10 minutes',
      expires_at = clock_timestamp() - interval '5 minutes'
      WHERE state_hash = $1`, [createHash('sha256').update(expired.state).digest('hex')]);
    expect(await consumer.execute(expired.state, binding)).toBeNull();
  });
  it('stores encrypted PKCE payload and restores it only with the correct binding', async () => {
    const binding = randomBytes(32).toString('base64url');
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    const uow = new TypeOrmUnitOfWork(db);
    const attempt = await new StoreLoginAttempt(uow, cipher).execute(binding);
    const [row] = await db.query('SELECT encrypted_payload FROM identity.login_attempts WHERE state_hash = $1',
      [createHash('sha256').update(attempt.state).digest('hex')]);
    expect(row.encrypted_payload.includes(Buffer.from(attempt.verifier))).toBe(false);
    const consumer = new ConsumeLoginAttempt(uow);
    const consumed = await consumer.execute(attempt.state, binding);
    expect(consumed).not.toBeNull();
    const payload = await cipher.decrypt(consumed!, { purpose: 'login-attempt',
      attemptId: consumed!.attemptId, bindingHash: createHash('sha256').update(binding).digest('hex') });
    expect(JSON.parse(payload.toString())).toEqual({ schemaVersion: 1, nonce: attempt.nonce, verifier: attempt.verifier });
    expect(await consumer.execute(attempt.state, binding)).toBeNull();
  });
  it('requires browser binding and permits exactly one concurrent consume', async () => {
    const command = new ConsumeLoginAttempt(new TypeOrmUnitOfWork(db));
    // First assert the missing implementation independently of schema availability.
    expect(await command.execute('missing', 'missing')).toBeNull();
    await db.query(`INSERT INTO identity.login_attempts
      (id, state_hash, binding_hash, encrypted_payload, key_version)
      VALUES ($1, $2, $3, $4, 1)`, [randomUUID(),
      createHash('sha256').update('state').digest('hex'),
      createHash('sha256').update('binding').digest('hex'), Buffer.from('opaque-ciphertext-fixture')]);
    expect(await command.execute('state', 'wrong')).toBeNull();
    const results = await Promise.all([command.execute('state', 'binding'), command.execute('state', 'binding')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)).toMatchObject({
      keyVersion: 1, ciphertext: Buffer.from('opaque-ciphertext-fixture'),
      attemptId: expect.any(String),
    });
  });
});
