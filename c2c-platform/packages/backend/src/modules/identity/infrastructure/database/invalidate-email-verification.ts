import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';

export class InvalidateEmailVerification {
  constructor(private readonly uow: TypeOrmUnitOfWork) {}
  async execute(userId: string): Promise<void> {
    await this.uow.execute(async (manager) => {
      await manager.query('SELECT id FROM identity.users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
      await manager.query(`UPDATE identity.users SET email_verified = false,
        version = version + 1, updated_at = clock_timestamp() WHERE id = $1`, [userId]);
      await manager.query(`UPDATE identity.sessions SET revoked_at = GREATEST(clock_timestamp(), created_at),
        version = version + 1 WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
    });
  }
}
