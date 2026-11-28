import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { ReadAccountEligibility } from '../../../identity/infrastructure/database/read-account-eligibility';

export type OwnSellerProfile = {
  sellerId: string;
  profileVersion: string;
  status: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  testData: true;
  fakeDisplayName: string;
  fakeDescription: string;
};

export class ReadOwnSellerProfile {
  constructor(private readonly uow: TypeOrmUnitOfWork) {}

  execute(userId: string): Promise<{ profile: OwnSellerProfile | null }> {
    return this.uow.execute(async manager => {
      const eligible = await new ReadAccountEligibility().execute(manager,userId);
      if (!eligible) return { profile: null };
      const rows = await manager.query(`SELECT p.id AS seller_id,p.current_profile_version::text AS profile_version,
        p.status,v.fake_display_name,v.fake_description
        FROM seller.seller_profiles p
        JOIN seller.seller_profile_versions v ON v.seller_id=p.id AND v.version=p.current_profile_version
        WHERE p.user_id=$1 FOR SHARE OF p,v`,[userId]) as Array<{
          seller_id:string; profile_version:string; status:OwnSellerProfile['status'];
          fake_display_name:string; fake_description:string;
        }>;
      const row=rows[0];
      return { profile: row ? { sellerId:row.seller_id,profileVersion:row.profile_version,status:row.status,
        testData:true,fakeDisplayName:row.fake_display_name,fakeDescription:row.fake_description } : null };
    });
  }
}
