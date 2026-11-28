import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateIdentityAndSellerFoundation1762946400000
  implements MigrationInterface
{
  name = 'CreateIdentityAndSellerFoundation1762946400000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE SCHEMA identity`);
    await queryRunner.query(`CREATE SCHEMA seller`);

    await queryRunner.query(`
      CREATE TABLE identity.users (
        id uuid CONSTRAINT pk_identity_users PRIMARY KEY,
        account_status text NOT NULL DEFAULT 'ACTIVE',
        email_verified boolean NOT NULL DEFAULT false,
        suspension_epoch bigint NOT NULL DEFAULT 0,
        version bigint NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT ck_identity_users_status
          CHECK (account_status IN ('ACTIVE', 'SUSPENDED', 'DEACTIVATED')),
        CONSTRAINT ck_identity_users_suspension_epoch CHECK (suspension_epoch >= 0),
        CONSTRAINT ck_identity_users_version CHECK (version > 0),
        CONSTRAINT ck_identity_users_timestamps CHECK (updated_at >= created_at)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE identity.user_identities (
        id uuid CONSTRAINT pk_identity_user_identities PRIMARY KEY,
        user_id uuid NOT NULL,
        provider text NOT NULL,
        provider_subject text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT fk_identity_user_identities_user
          FOREIGN KEY (user_id) REFERENCES identity.users(id),
        CONSTRAINT uq_identity_user_identities_provider_subject
          UNIQUE (provider, provider_subject),
        CONSTRAINT ck_identity_user_identities_provider CHECK (btrim(provider) <> ''),
        CONSTRAINT ck_identity_user_identities_subject CHECK (btrim(provider_subject) <> '')
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_identity_user_identities_user_id
      ON identity.user_identities (user_id)
    `);

    await queryRunner.query(`
      CREATE TABLE identity.role_grants (
        user_id uuid NOT NULL,
        role_code text NOT NULL,
        granted_by uuid,
        granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT pk_identity_role_grants PRIMARY KEY (user_id, role_code),
        CONSTRAINT ck_identity_role_grants_role
          CHECK (role_code IN ('USER', 'MODERATOR', 'ADMIN')),
        CONSTRAINT fk_identity_role_grants_user
          FOREIGN KEY (user_id) REFERENCES identity.users(id),
        CONSTRAINT fk_identity_role_grants_actor
          FOREIGN KEY (granted_by) REFERENCES identity.users(id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_identity_role_grants_granted_by
      ON identity.role_grants (granted_by) WHERE granted_by IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE identity.sessions (
        id uuid CONSTRAINT pk_identity_sessions PRIMARY KEY,
        user_id uuid NOT NULL,
        credential_hash varchar(128) NOT NULL,
        session_kind text NOT NULL,
        version bigint NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        absolute_expires_at timestamptz NOT NULL,
        idle_expires_at timestamptz NOT NULL,
        last_activity_at timestamptz NOT NULL,
        revoked_at timestamptz,
        CONSTRAINT uq_identity_sessions_credential_hash UNIQUE (credential_hash),
        CONSTRAINT fk_identity_sessions_user
          FOREIGN KEY (user_id) REFERENCES identity.users(id),
        CONSTRAINT ck_identity_sessions_kind
          CHECK (session_kind IN ('USER', 'PRIVILEGED')),
        CONSTRAINT ck_identity_sessions_version CHECK (version > 0),
        CONSTRAINT ck_identity_sessions_absolute_expiry
          CHECK (absolute_expires_at > created_at),
        CONSTRAINT ck_identity_sessions_idle_expiry
          CHECK (idle_expires_at > created_at AND idle_expires_at <= absolute_expires_at),
        CONSTRAINT ck_identity_sessions_activity
          CHECK (last_activity_at >= created_at AND last_activity_at < absolute_expires_at),
        CONSTRAINT ck_identity_sessions_revoked_at
          CHECK (revoked_at IS NULL OR revoked_at >= created_at)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_identity_sessions_user_revoked
      ON identity.sessions (user_id, revoked_at)
    `);
    await queryRunner.query(`
      CREATE INDEX ix_identity_sessions_expiry
      ON identity.sessions (idle_expires_at, absolute_expires_at)
    `);

    await queryRunner.query(`
      CREATE TABLE identity.session_provider_tokens (
        session_id uuid CONSTRAINT pk_identity_session_provider_tokens PRIMARY KEY,
        encrypted_token_bundle bytea NOT NULL,
        key_version integer NOT NULL,
        provider_expires_at timestamptz NOT NULL,
        refresh_version bigint NOT NULL DEFAULT 1,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT fk_identity_session_provider_tokens_session
          FOREIGN KEY (session_id) REFERENCES identity.sessions(id),
        CONSTRAINT ck_identity_session_provider_tokens_key_version CHECK (key_version > 0),
        CONSTRAINT ck_identity_session_provider_tokens_refresh_version CHECK (refresh_version > 0),
        CONSTRAINT ck_identity_session_provider_tokens_ciphertext
          CHECK (octet_length(encrypted_token_bundle) > 0)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE identity.socket_ticket_nonces (
        nonce_hash varchar(128) CONSTRAINT pk_identity_socket_ticket_nonces PRIMARY KEY,
        session_id uuid NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz,
        CONSTRAINT fk_identity_socket_ticket_nonces_session
          FOREIGN KEY (session_id) REFERENCES identity.sessions(id),
        CONSTRAINT ck_identity_socket_ticket_nonces_hash CHECK (btrim(nonce_hash) <> ''),
        CONSTRAINT ck_identity_socket_ticket_nonces_expiry CHECK (expires_at > created_at),
        CONSTRAINT ck_identity_socket_ticket_nonces_consumed
          CHECK (consumed_at IS NULL OR consumed_at >= created_at)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_identity_socket_ticket_nonces_session
      ON identity.socket_ticket_nonces (session_id)
    `);
    await queryRunner.query(`
      CREATE INDEX ix_identity_socket_ticket_nonces_expiry
      ON identity.socket_ticket_nonces (expires_at)
    `);

    await queryRunner.query(`
      CREATE TABLE seller.seller_profiles (
        id uuid CONSTRAINT pk_seller_profiles PRIMARY KEY,
        user_id uuid NOT NULL,
        current_profile_version bigint NOT NULL,
        status text NOT NULL DEFAULT 'DRAFT',
        suspension_epoch bigint NOT NULL DEFAULT 0,
        version bigint NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_seller_profiles_user UNIQUE (user_id),
        CONSTRAINT uq_seller_profiles_id_user UNIQUE (id, user_id),
        CONSTRAINT fk_seller_profiles_user FOREIGN KEY (user_id) REFERENCES identity.users(id),
        CONSTRAINT ck_seller_profiles_current_version CHECK (current_profile_version > 0),
        CONSTRAINT ck_seller_profiles_status
          CHECK (status IN ('DRAFT', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED')),
        CONSTRAINT ck_seller_profiles_suspension_epoch CHECK (suspension_epoch >= 0),
        CONSTRAINT ck_seller_profiles_version CHECK (version > 0),
        CONSTRAINT ck_seller_profiles_timestamps CHECK (updated_at >= created_at)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE seller.seller_profile_versions (
        seller_id uuid NOT NULL,
        version bigint NOT NULL,
        fake_display_name text NOT NULL,
        fake_description text NOT NULL,
        submitted_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT pk_seller_profile_versions PRIMARY KEY (seller_id, version),
        CONSTRAINT fk_seller_profile_versions_seller
          FOREIGN KEY (seller_id) REFERENCES seller.seller_profiles(id),
        CONSTRAINT ck_seller_profile_versions_version CHECK (version > 0),
        CONSTRAINT ck_seller_profile_versions_display_name CHECK (btrim(fake_display_name) <> ''),
        CONSTRAINT ck_seller_profile_versions_description CHECK (btrim(fake_description) <> ''),
        CONSTRAINT ck_seller_profile_versions_submitted
          CHECK (submitted_at IS NULL OR submitted_at >= created_at)
      )
    `);

    await queryRunner.query(`
      ALTER TABLE seller.seller_profiles
      ADD CONSTRAINT fk_seller_profiles_current_version
      FOREIGN KEY (id, current_profile_version)
      REFERENCES seller.seller_profile_versions(seller_id, version)
      DEFERRABLE INITIALLY DEFERRED
    `);

    await queryRunner.query(`
      CREATE TABLE seller.seller_verifications (
        id uuid CONSTRAINT pk_seller_verifications PRIMARY KEY,
        seller_id uuid NOT NULL,
        profile_version bigint NOT NULL,
        subject_user_id uuid NOT NULL,
        reviewer_id uuid NOT NULL,
        decision text NOT NULL,
        reason text NOT NULL,
        decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_seller_verifications_profile_version UNIQUE (seller_id, profile_version),
        CONSTRAINT fk_seller_verifications_profile_version
          FOREIGN KEY (seller_id, profile_version)
          REFERENCES seller.seller_profile_versions(seller_id, version),
        CONSTRAINT fk_seller_verifications_subject
          FOREIGN KEY (seller_id, subject_user_id)
          REFERENCES seller.seller_profiles(id, user_id),
        CONSTRAINT fk_seller_verifications_reviewer
          FOREIGN KEY (reviewer_id) REFERENCES identity.users(id),
        CONSTRAINT ck_seller_verifications_decision
          CHECK (decision IN ('APPROVED', 'REJECTED')),
        CONSTRAINT ck_seller_verifications_reason CHECK (btrim(reason) <> ''),
        CONSTRAINT ck_seller_verifications_no_self_review CHECK (reviewer_id <> subject_user_id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_seller_verifications_reviewer
      ON seller.seller_verifications (reviewer_id)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP SCHEMA seller CASCADE`);
    await queryRunner.query(`DROP SCHEMA identity CASCADE`);
  }
}
