import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateIdentityPermissions1794528000000 implements MigrationInterface {
  name = 'CreateIdentityPermissions1794528000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE identity.permissions (
        code text PRIMARY KEY,
        CONSTRAINT ck_identity_permissions_code CHECK (btrim(code) <> '')
      )
    `);
    await queryRunner.query(`
      CREATE TABLE identity.role_permissions (
        role_code text NOT NULL CHECK (role_code IN ('USER', 'MODERATOR', 'ADMIN')),
        permission_code text NOT NULL REFERENCES identity.permissions(code),
        PRIMARY KEY (role_code, permission_code)
      )
    `);
    await queryRunner.query(`
      INSERT INTO identity.permissions (code)
      VALUES ('seller.review'), ('identity.role.grant'), ('identity.role.revoke')
    `);
    await queryRunner.query(`
      INSERT INTO identity.role_permissions (role_code, permission_code)
      VALUES ('MODERATOR', 'seller.review'), ('ADMIN', 'seller.review'),
             ('ADMIN', 'identity.role.grant'), ('ADMIN', 'identity.role.revoke')
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE identity.role_permissions');
    await queryRunner.query('DROP TABLE identity.permissions');
  }
}
