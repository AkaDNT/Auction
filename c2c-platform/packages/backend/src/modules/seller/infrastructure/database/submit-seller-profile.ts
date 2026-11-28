import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import {createHash,randomUUID} from 'node:crypto';
import {parseSellerSubmission,InvalidSellerInputError} from '../../application/parse-seller-commands';
import {AuthorizeSessionCommand} from '../../../identity/infrastructure/database/authorize-session-command';
import {CommandJournal,CommandConflictError} from '../../../integration/infrastructure/database/command-journal';
import { nextSubmissionVersion } from '../../application/seller-profile-policy';

export type SellerSubmissionResult = { sellerId: string; profileVersion: string; status: 'PENDING_REVIEW' };
export class SubmitSellerProfile {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly origin: string) {}
  async execute(credential: string, origin: unknown, csrf: unknown, key: string, body: unknown): Promise<SellerSubmissionResult> {
    const input=parseSellerSubmission(body);
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) throw new InvalidSellerInputError();
    const hash=createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.uow.execute(async manager=>{
      const identity=new AuthorizeSessionCommand();const journal=new CommandJournal();
      const actor=await identity.owner(manager,credential);
      const prior=await journal.reserve(manager,actor,'seller.profile.submit',key,hash);
      await identity.execute(manager,credential,origin,csrf,this.origin);
      if(prior!==null) return prior as SellerSubmissionResult;
      const candidateId=randomUUID();
      const inserted=await manager.query(`WITH created AS (INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
        VALUES($1,$2,1,'PENDING_REVIEW') ON CONFLICT(user_id) DO NOTHING RETURNING id) SELECT id FROM created`,[candidateId,actor]);
      const [profile]=await manager.query(`SELECT id,current_profile_version::text,status FROM seller.seller_profiles WHERE user_id=$1 FOR NO KEY UPDATE`,[actor]);
      if(!profile) throw new CommandConflictError();
      const created=inserted.length===1;
      const version = nextSubmissionVersion(profile, created, input.expectedVersion);
      if (version === null) throw new CommandConflictError();
      await manager.query(`WITH timing AS (SELECT clock_timestamp() AS now)
        INSERT INTO seller.seller_profile_versions
          (seller_id,version,fake_display_name,fake_description,submitted_at,created_at)
        SELECT $1,$2,$3,$4,timing.now,timing.now FROM timing`,
      [profile.id,version,input.fakeDisplayName,input.fakeDescription]);
      let aggregateVersion='1';
      if(!created) {
        await manager.query(`UPDATE seller.seller_profiles SET current_profile_version=$2,status='PENDING_REVIEW',
          version=version+1,updated_at=clock_timestamp() WHERE id=$1`,[profile.id,version]);
        const [updated]=await manager.query('SELECT version::text AS aggregate_version FROM seller.seller_profiles WHERE id=$1',[profile.id]);
        aggregateVersion=updated.aggregate_version;
      }
      const result:SellerSubmissionResult={sellerId:profile.id,profileVersion:version,status:'PENDING_REVIEW'};
      await journal.recordSubmission(manager,actor,profile.id,version,aggregateVersion);
      await journal.complete(manager,actor,'seller.profile.submit',key,profile.id,result);
      return result;
    });
  }
}
