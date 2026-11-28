import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateListingAuctionFoundation1762947300000 implements MigrationInterface {
  name = 'CreateListingAuctionFoundation1762947300000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE SCHEMA listing`);
    await queryRunner.query(`CREATE SCHEMA moderation`);
    await queryRunner.query(`CREATE SCHEMA auction`);

    await queryRunner.query(`
      CREATE TABLE listing.categories (
        code text CONSTRAINT pk_listing_categories PRIMARY KEY,
        label text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT ck_listing_categories_code CHECK (btrim(code) <> ''),
        CONSTRAINT ck_listing_categories_label CHECK (btrim(label) <> '')
      )
    `);
    await queryRunner.query(`
      CREATE TABLE listing.conditions (
        code text CONSTRAINT pk_listing_conditions PRIMARY KEY,
        label text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT ck_listing_conditions_code CHECK (btrim(code) <> ''),
        CONSTRAINT ck_listing_conditions_label CHECK (btrim(label) <> '')
      )
    `);

    await queryRunner.query(`
      CREATE TABLE listing.listings (
        id uuid CONSTRAINT pk_listing_listings PRIMARY KEY,
        seller_id uuid NOT NULL,
        seller_user_id uuid NOT NULL,
        current_version bigint NOT NULL,
        status text NOT NULL DEFAULT 'DRAFT',
        version bigint NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_listing_listings_id_seller_user UNIQUE (id, seller_user_id),
        CONSTRAINT fk_listing_listings_seller
          FOREIGN KEY (seller_id, seller_user_id)
          REFERENCES seller.seller_profiles(id, user_id),
        CONSTRAINT ck_listing_listings_current_version CHECK (current_version > 0),
        CONSTRAINT ck_listing_listings_status
          CHECK (status IN ('DRAFT', 'PENDING_REVIEW', 'REJECTED', 'APPROVED', 'PUBLISHED', 'SUSPENDED', 'ARCHIVED')),
        CONSTRAINT ck_listing_listings_version CHECK (version > 0),
        CONSTRAINT ck_listing_listings_timestamps CHECK (updated_at >= created_at)
      )
    `);
    await queryRunner.query(`CREATE INDEX ix_listing_listings_seller ON listing.listings (seller_id)`);
    await queryRunner.query(`CREATE INDEX ix_listing_listings_status ON listing.listings (status)`);

    await queryRunner.query(`
      CREATE TABLE listing.listing_versions (
        listing_id uuid NOT NULL,
        version bigint NOT NULL,
        title text NOT NULL,
        description text NOT NULL,
        category_code text NOT NULL,
        condition_code text NOT NULL,
        submitted_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT pk_listing_listing_versions PRIMARY KEY (listing_id, version),
        CONSTRAINT fk_listing_listing_versions_listing
          FOREIGN KEY (listing_id) REFERENCES listing.listings(id),
        CONSTRAINT fk_listing_listing_versions_category
          FOREIGN KEY (category_code) REFERENCES listing.categories(code),
        CONSTRAINT fk_listing_listing_versions_condition
          FOREIGN KEY (condition_code) REFERENCES listing.conditions(code),
        CONSTRAINT ck_listing_listing_versions_version CHECK (version > 0),
        CONSTRAINT ck_listing_listing_versions_title CHECK (btrim(title) <> ''),
        CONSTRAINT ck_listing_listing_versions_description CHECK (btrim(description) <> ''),
        CONSTRAINT ck_listing_listing_versions_submitted
          CHECK (submitted_at IS NULL OR submitted_at >= created_at)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_listing_versions_category_condition
      ON listing.listing_versions (category_code, condition_code)
    `);
    await queryRunner.query(`
      ALTER TABLE listing.listings
      ADD CONSTRAINT fk_listing_listings_current_version
      FOREIGN KEY (id, current_version)
      REFERENCES listing.listing_versions(listing_id, version)
      DEFERRABLE INITIALLY DEFERRED
    `);

    await queryRunner.query(`
      CREATE TABLE listing.listing_media (
        id uuid CONSTRAINT pk_listing_listing_media PRIMARY KEY,
        listing_id uuid NOT NULL,
        listing_version bigint NOT NULL,
        object_key text NOT NULL,
        processing_state text NOT NULL DEFAULT 'UPLOADED',
        position integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_listing_listing_media_object_key UNIQUE (object_key),
        CONSTRAINT fk_listing_listing_media_version
          FOREIGN KEY (listing_id, listing_version)
          REFERENCES listing.listing_versions(listing_id, version),
        CONSTRAINT ck_listing_listing_media_object_key CHECK (btrim(object_key) <> ''),
        CONSTRAINT ck_listing_listing_media_state
          CHECK (processing_state IN ('UPLOADED', 'PROCESSING', 'READY', 'REJECTED')),
        CONSTRAINT ck_listing_listing_media_position CHECK (position >= 0),
        CONSTRAINT ck_listing_listing_media_timestamps CHECK (updated_at >= created_at)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_listing_media_version_position
      ON listing.listing_media (listing_id, listing_version, position)
    `);

    await queryRunner.query(`
      CREATE TABLE moderation.listing_reviews (
        id uuid CONSTRAINT pk_moderation_listing_reviews PRIMARY KEY,
        listing_id uuid NOT NULL,
        listing_version bigint NOT NULL,
        subject_user_id uuid NOT NULL,
        reviewer_id uuid NOT NULL,
        decision text NOT NULL,
        reason text NOT NULL,
        decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_moderation_listing_reviews_version UNIQUE (listing_id, listing_version),
        CONSTRAINT fk_moderation_listing_reviews_version
          FOREIGN KEY (listing_id, listing_version)
          REFERENCES listing.listing_versions(listing_id, version),
        CONSTRAINT fk_moderation_listing_reviews_subject
          FOREIGN KEY (listing_id, subject_user_id)
          REFERENCES listing.listings(id, seller_user_id),
        CONSTRAINT fk_moderation_listing_reviews_reviewer
          FOREIGN KEY (reviewer_id) REFERENCES identity.users(id),
        CONSTRAINT ck_moderation_listing_reviews_decision
          CHECK (decision IN ('APPROVED', 'REJECTED')),
        CONSTRAINT ck_moderation_listing_reviews_reason CHECK (btrim(reason) <> ''),
        CONSTRAINT ck_moderation_listing_reviews_no_self_review CHECK (reviewer_id <> subject_user_id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_moderation_listing_reviews_reviewer
      ON moderation.listing_reviews (reviewer_id)
    `);

    await queryRunner.query(`
      CREATE TABLE auction.auctions (
        id uuid CONSTRAINT pk_auction_auctions PRIMARY KEY,
        listing_id uuid NOT NULL,
        listing_version bigint NOT NULL,
        seller_user_id uuid NOT NULL,
        starts_at timestamptz NOT NULL,
        initial_ends_at timestamptz NOT NULL,
        ends_at timestamptz NOT NULL,
        status text NOT NULL DEFAULT 'SCHEDULED',
        starting_price bigint NOT NULL,
        increment bigint NOT NULL,
        current_price bigint NOT NULL,
        leading_bid_id uuid,
        last_sequence_no bigint NOT NULL DEFAULT 0,
        version bigint NOT NULL DEFAULT 1,
        seller_account_epoch bigint NOT NULL,
        seller_profile_epoch bigint NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_auction_auctions_target
          UNIQUE (id, listing_id, listing_version, seller_user_id),
        CONSTRAINT fk_auction_auctions_listing_version
          FOREIGN KEY (listing_id, listing_version)
          REFERENCES listing.listing_versions(listing_id, version),
        CONSTRAINT fk_auction_auctions_listing_owner
          FOREIGN KEY (listing_id, seller_user_id)
          REFERENCES listing.listings(id, seller_user_id),
        CONSTRAINT ck_auction_auctions_status
          CHECK (status IN ('SCHEDULED', 'LIVE', 'SUSPENDED', 'ENDED', 'UNSOLD', 'CANCELLED')),
        CONSTRAINT ck_auction_auctions_initial_duration
          CHECK (initial_ends_at >= starts_at + interval '1 hour'
             AND initial_ends_at <= starts_at + interval '7 days'),
        CONSTRAINT ck_auction_auctions_extended_deadline CHECK (ends_at >= initial_ends_at),
        CONSTRAINT ck_auction_auctions_starting_price
          CHECK (starting_price BETWEEN 1000 AND 1000000000),
        CONSTRAINT ck_auction_auctions_increment
          CHECK (increment BETWEEN 1000 AND 1000000000),
        CONSTRAINT ck_auction_auctions_current_price
          CHECK (current_price BETWEEN 1000 AND 1000000000000),
        CONSTRAINT ck_auction_auctions_sequence CHECK (last_sequence_no >= 0),
        CONSTRAINT ck_auction_auctions_version CHECK (version > 0),
        CONSTRAINT ck_auction_auctions_epochs
          CHECK (seller_account_epoch >= 0 AND seller_profile_epoch >= 0),
        CONSTRAINT ck_auction_auctions_timestamps CHECK (updated_at >= created_at)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_auction_active_listing
      ON auction.auctions (listing_id)
      WHERE status IN ('SCHEDULED', 'LIVE', 'SUSPENDED')
    `);
    await queryRunner.query(`
      CREATE INDEX ix_auction_due
      ON auction.auctions (ends_at, id)
      WHERE status = 'LIVE'
    `);

    await queryRunner.query(`
      CREATE TABLE auction.bids (
        id uuid CONSTRAINT pk_auction_bids PRIMARY KEY,
        auction_id uuid NOT NULL,
        bidder_id uuid NOT NULL,
        amount bigint NOT NULL,
        sequence_no bigint NOT NULL,
        bidder_suspension_epoch bigint NOT NULL,
        accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        command_id uuid NOT NULL,
        CONSTRAINT uq_auction_bids_sequence UNIQUE (auction_id, sequence_no),
        CONSTRAINT uq_auction_bids_auction_id UNIQUE (auction_id, id),
        CONSTRAINT uq_auction_bids_winner_identity UNIQUE (auction_id, id, bidder_id),
        CONSTRAINT uq_auction_bids_command UNIQUE (command_id),
        CONSTRAINT fk_auction_bids_auction FOREIGN KEY (auction_id) REFERENCES auction.auctions(id),
        CONSTRAINT fk_auction_bids_bidder FOREIGN KEY (bidder_id) REFERENCES identity.users(id),
        CONSTRAINT ck_auction_bids_amount CHECK (amount BETWEEN 1000 AND 1000000000000),
        CONSTRAINT ck_auction_bids_sequence CHECK (sequence_no > 0),
        CONSTRAINT ck_auction_bids_epoch CHECK (bidder_suspension_epoch >= 0)
      )
    `);
    await queryRunner.query(`CREATE INDEX ix_auction_bids_history ON auction.bids (auction_id, sequence_no DESC)`);
    await queryRunner.query(`CREATE INDEX ix_auction_bids_bidder ON auction.bids (bidder_id)`);
    await queryRunner.query(`
      ALTER TABLE auction.auctions
      ADD CONSTRAINT fk_auction_auctions_leading_bid
      FOREIGN KEY (id, leading_bid_id)
      REFERENCES auction.bids(auction_id, id)
    `);

    await queryRunner.query(`
      CREATE TABLE auction.auction_results (
        id uuid CONSTRAINT pk_auction_results PRIMARY KEY,
        auction_id uuid NOT NULL,
        terminal_state text NOT NULL,
        winning_bid_id uuid,
        winner_id uuid,
        final_amount bigint,
        result_finalized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        result_version bigint NOT NULL DEFAULT 1,
        CONSTRAINT uq_auction_results_auction UNIQUE (auction_id),
        CONSTRAINT fk_auction_results_auction FOREIGN KEY (auction_id) REFERENCES auction.auctions(id),
        CONSTRAINT fk_auction_results_winning_bid
          FOREIGN KEY (auction_id, winning_bid_id, winner_id)
          REFERENCES auction.bids(auction_id, id, bidder_id),
        CONSTRAINT ck_auction_results_terminal_state
          CHECK (terminal_state IN ('ENDED', 'UNSOLD', 'CANCELLED')),
        CONSTRAINT ck_auction_results_payload
          CHECK ((terminal_state = 'ENDED'
                  AND winning_bid_id IS NOT NULL AND winner_id IS NOT NULL
                  AND final_amount BETWEEN 1000 AND 1000000000000)
              OR (terminal_state IN ('UNSOLD', 'CANCELLED')
                  AND winning_bid_id IS NULL AND winner_id IS NULL AND final_amount IS NULL)),
        CONSTRAINT ck_auction_results_version CHECK (result_version > 0)
      )
    `);
    await queryRunner.query(`CREATE INDEX ix_auction_results_winner ON auction.auction_results (winner_id) WHERE winner_id IS NOT NULL`);

    await queryRunner.query(`
      CREATE TABLE listing.publications (
        id uuid CONSTRAINT pk_listing_publications PRIMARY KEY,
        listing_id uuid NOT NULL,
        listing_version bigint NOT NULL,
        auction_id uuid NOT NULL,
        seller_user_id uuid NOT NULL,
        published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        hidden_at timestamptz,
        visibility_version bigint NOT NULL DEFAULT 1,
        seller_account_epoch bigint NOT NULL,
        seller_profile_epoch bigint NOT NULL,
        CONSTRAINT uq_listing_publications_auction UNIQUE (auction_id),
        CONSTRAINT fk_listing_publications_listing_version
          FOREIGN KEY (listing_id, listing_version)
          REFERENCES listing.listing_versions(listing_id, version),
        CONSTRAINT fk_listing_publications_auction_target
          FOREIGN KEY (auction_id, listing_id, listing_version, seller_user_id)
          REFERENCES auction.auctions(id, listing_id, listing_version, seller_user_id),
        CONSTRAINT ck_listing_publications_hidden
          CHECK (hidden_at IS NULL OR hidden_at >= published_at),
        CONSTRAINT ck_listing_publications_version CHECK (visibility_version > 0),
        CONSTRAINT ck_listing_publications_epochs
          CHECK (seller_account_epoch >= 0 AND seller_profile_epoch >= 0)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_publications_public_visibility
      ON listing.publications (published_at DESC, id DESC)
      WHERE hidden_at IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP SCHEMA auction CASCADE`);
    await queryRunner.query(`DROP SCHEMA moderation CASCADE`);
    await queryRunner.query(`DROP SCHEMA listing CASCADE`);
  }
}
