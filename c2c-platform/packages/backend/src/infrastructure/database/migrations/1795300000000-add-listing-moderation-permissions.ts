import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddListingModerationPermissions1795300000000 implements MigrationInterface {
  name = 'AddListingModerationPermissions1795300000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO identity.permissions (code)
      VALUES ('listing.review'), ('listing.suspend')
    `);
    await queryRunner.query(`
      INSERT INTO identity.role_permissions (role_code, permission_code)
      VALUES ('MODERATOR', 'listing.review'),
             ('ADMIN', 'listing.review'),
             ('ADMIN', 'listing.suspend')
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM identity.role_permissions
      WHERE permission_code IN ('listing.review', 'listing.suspend')
    `);
    await queryRunner.query(`
      DELETE FROM identity.permissions
      WHERE code IN ('listing.review', 'listing.suspend')
    `);
  }
}
