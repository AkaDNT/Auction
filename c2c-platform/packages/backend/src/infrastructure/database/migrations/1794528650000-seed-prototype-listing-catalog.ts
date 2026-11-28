import type { MigrationInterface, QueryRunner } from 'typeorm';

export class SeedPrototypeListingCatalog1794528650000 implements MigrationInterface {
  name = 'SeedPrototypeListingCatalog1794528650000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO listing.categories (code, label)
      VALUES
        ('electronics', 'Điện tử'),
        ('home-goods', 'Đồ gia dụng'),
        ('books', 'Sách'),
        ('fashion', 'Thời trang'),
        ('collectibles', 'Đồ sưu tầm thông thường')
      ON CONFLICT (code) DO NOTHING
    `);
    await queryRunner.query(`
      INSERT INTO listing.conditions (code, label)
      VALUES
        ('new', 'Mới'),
        ('used-good', 'Đã qua sử dụng, hoạt động tốt'),
        ('used-fair', 'Đã qua sử dụng, có dấu hiệu hao mòn rõ')
      ON CONFLICT (code) DO NOTHING
    `);
  }

  async down(): Promise<void> {
    // Existing rows are deliberately preserved because this migration may adopt
    // catalog codes that were already in use before it was applied.
  }
}
