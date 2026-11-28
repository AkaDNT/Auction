import { randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../../../identity/infrastructure/crypto/local-token-cipher';
import { CreateUserSession } from '../../../identity/infrastructure/database/create-user-session';
import { SubmitSellerProfile } from './submit-seller-profile';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

describe('Seller submission production transaction', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let command: SubmitSellerProfile;
  const origin = 'http://localhost:3000';
  const body = {testData:true,fakeDisplayName:' Fake seller ',fakeDescription:' Fixture shop description ',expectedVersion:null};
  beforeAll(async()=>{
    ({dataSource:db,dispose}=await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    command=new SubmitSellerProfile(new TypeOrmUnitOfWork(db),origin);
  });
  afterAll(async()=>{await dispose();});
  async function actor(emailVerified=true){
    const userId=randomUUID();
    await db.query('INSERT INTO identity.users(id,email_verified) VALUES($1,$2)',[userId,emailVerified]);
    const csrf=randomBytes(32).toString('base64url');
    const credential=await new CreateUserSession(new TypeOrmUnitOfWork(db),new LocalTokenCipher(new Map([[1,randomBytes(32)]]),1,'local'))
      .execute(userId,Buffer.from('provider fixture'),new Date(Date.now()+86400000),undefined,undefined,csrf);
    return {userId,csrf,credential};
  }
  it('commits one normalized pending profile, immutable version, journal, audit and outbox on concurrent retries',async()=>{
    const f=await actor();const key=randomUUID();
    const results=await Promise.all(Array.from({length:4},()=>command.execute(f.credential,origin,f.csrf,key,body)));
    expect(new Set(results.map(result=>result.sellerId)).size).toBe(1);
    expect(results[0]).toEqual({sellerId:expect.any(String),profileVersion:'1',status:'PENDING_REVIEW'});
    expect(await db.query('SELECT fake_display_name,fake_description FROM seller.seller_profile_versions WHERE seller_id=$1',[results[0].sellerId]))
      .toEqual([{fake_display_name:'Fake seller',fake_description:'Fixture shop description'}]);
    for(const table of ['command_idempotency','audit_logs']) {
      expect(await db.query(`SELECT count(*)::int AS count FROM integration.${table} WHERE actor_id=$1`,[f.userId])).toEqual([{count:1}]);
    }
    expect(await db.query('SELECT count(*)::int AS count FROM integration.outbox_events WHERE aggregate_id=$1',[results[0].sellerId])).toEqual([{count:1}]);
    const schema=JSON.parse(readFileSync(resolve(__dirname,'../../../../../../contracts/events/seller-profile-submitted.v1.schema.json'),'utf8'));
    const [event]=await db.query('SELECT payload,event_type,schema_version FROM integration.outbox_events WHERE aggregate_id=$1',[results[0].sellerId]);
    expect(Object.keys(event.payload).sort()).toEqual([...schema.required].sort());
    expect(event).toEqual({payload:{sellerId:results[0].sellerId,profileVersion:'1',testData:true},event_type:'seller.profile.submitted.v1',schema_version:1});
    await expect(command.execute(f.credential,origin,f.csrf,key,{...body,fakeDisplayName:'Changed name'})).rejects.toMatchObject({code:'COMMAND_CONFLICT'});
  });
  it('creates a new version on resubmit and rejects a stale expected version',async()=>{
    const f=await actor();const first=await command.execute(f.credential,origin,f.csrf,randomUUID(),body);
    const second=await command.execute(f.credential,origin,f.csrf,randomUUID(),{...body,expectedVersion:'1',fakeDisplayName:'Changed seller'});
    expect(second).toEqual({...first,profileVersion:'2'});
    await expect(command.execute(f.credential,origin,f.csrf,randomUUID(),{...body,expectedVersion:'1'})).rejects.toMatchObject({code:'COMMAND_CONFLICT'});
    expect(await db.query('SELECT count(*)::int AS count FROM seller.seller_profile_versions WHERE seller_id=$1',[first.sellerId])).toEqual([{count:2}]);
  });
  it('rejects unverified email and wrong CSRF without profile effects',async()=>{
    const unverified=await actor(false);const valid=await actor();
    await expect(command.execute(unverified.credential,origin,unverified.csrf,randomUUID(),body)).rejects.toMatchObject({code:'INVALID_SESSION'});
    await expect(command.execute(valid.credential,origin,randomBytes(32).toString('base64url'),randomUUID(),body)).rejects.toMatchObject({code:'INVALID_SESSION_CSRF'});
    expect(await db.query('SELECT count(*)::int AS count FROM seller.seller_profiles WHERE user_id IN ($1,$2)',[unverified.userId,valid.userId])).toEqual([{count:0}]);
  });
  it('invalidates approved state on a new version and never resubmits suspended profiles',async()=>{
    const f=await actor();const first=await command.execute(f.credential,origin,f.csrf,randomUUID(),body);
    await db.query("UPDATE seller.seller_profiles SET status='APPROVED' WHERE id=$1",[first.sellerId]);
    expect(await command.execute(f.credential,origin,f.csrf,randomUUID(),{...body,expectedVersion:'1'})).toEqual({...first,profileVersion:'2'});
    expect(await db.query('SELECT status FROM seller.seller_profiles WHERE id=$1',[first.sellerId])).toEqual([{status:'PENDING_REVIEW'}]);
    await db.query("UPDATE seller.seller_profiles SET status='SUSPENDED' WHERE id=$1",[first.sellerId]);
    await expect(command.execute(f.credential,origin,f.csrf,randomUUID(),{...body,expectedVersion:'2'})).rejects.toMatchObject({code:'COMMAND_CONFLICT'});
  });
  it('rolls profile/version/audit/idempotency back when durable event storage fails',async()=>{
    const f=await actor();
    await db.query(`CREATE FUNCTION integration.reject_seller_event_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture outbox unavailable'; END $$`);
    await db.query(`CREATE TRIGGER reject_seller_event_fixture BEFORE INSERT ON integration.outbox_events
      FOR EACH ROW EXECUTE FUNCTION integration.reject_seller_event_fixture()`);
    try {
      await expect(command.execute(f.credential,origin,f.csrf,randomUUID(),body)).rejects.toThrow('fixture outbox unavailable');
      expect(await db.query('SELECT count(*)::int AS count FROM seller.seller_profiles WHERE user_id=$1',[f.userId])).toEqual([{count:0}]);
      for(const table of ['command_idempotency','audit_logs']) expect(await db.query(`SELECT count(*)::int AS count FROM integration.${table} WHERE actor_id=$1`,[f.userId])).toEqual([{count:0}]);
    } finally {
      await db.query('DROP TRIGGER reject_seller_event_fixture ON integration.outbox_events');
      await db.query('DROP FUNCTION integration.reject_seller_event_fixture()');
    }
  });
});
