import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateBillingIntegrationFoundation1762948200000 implements MigrationInterface {
  name = 'CreateBillingIntegrationFoundation1762948200000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE SCHEMA billing`);
    await queryRunner.query(`CREATE SCHEMA entitlement`);
    await queryRunner.query(`CREATE SCHEMA integration`);
    await queryRunner.query(`CREATE SCHEMA contact`);
    await queryRunner.query(`CREATE SCHEMA notification`);

    await queryRunner.query(`
      CREATE TABLE billing.service_products (
        code text CONSTRAINT pk_billing_service_products PRIMARY KEY,
        label text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT ck_billing_service_products_code CHECK (btrim(code) <> ''),
        CONSTRAINT ck_billing_service_products_label CHECK (btrim(label) <> '')
      )
    `);
    await queryRunner.query(`
      CREATE TABLE billing.service_price_versions (
        product_code text NOT NULL,
        version bigint NOT NULL,
        amount_vnd bigint NOT NULL,
        currency text NOT NULL DEFAULT 'VND',
        effective_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT pk_billing_service_price_versions PRIMARY KEY (product_code, version),
        CONSTRAINT fk_billing_service_price_versions_product
          FOREIGN KEY (product_code) REFERENCES billing.service_products(code),
        CONSTRAINT ck_billing_service_price_versions_version CHECK (version > 0),
        CONSTRAINT ck_billing_service_price_versions_amount CHECK (amount_vnd > 0),
        CONSTRAINT ck_billing_service_price_versions_currency CHECK (currency = 'VND')
      )
    `);

    await queryRunner.query(`
      CREATE TABLE billing.service_orders (
        id uuid CONSTRAINT pk_billing_service_orders PRIMARY KEY,
        seller_id uuid NOT NULL,
        listing_id uuid NOT NULL,
        auction_id uuid NOT NULL,
        amount_snapshot bigint NOT NULL,
        currency text NOT NULL DEFAULT 'VND',
        application_state text NOT NULL DEFAULT 'PENDING',
        version bigint NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT fk_billing_service_orders_seller
          FOREIGN KEY (seller_id) REFERENCES seller.seller_profiles(id),
        CONSTRAINT fk_billing_service_orders_listing
          FOREIGN KEY (listing_id) REFERENCES listing.listings(id),
        CONSTRAINT fk_billing_service_orders_auction
          FOREIGN KEY (auction_id) REFERENCES auction.auctions(id),
        CONSTRAINT ck_billing_service_orders_amount CHECK (amount_snapshot > 0),
        CONSTRAINT ck_billing_service_orders_currency CHECK (currency = 'VND'),
        CONSTRAINT ck_billing_service_orders_state
          CHECK (application_state IN ('PENDING', 'PAID', 'EXPIRED', 'NEEDS_REVIEW', 'CANCELLED')),
        CONSTRAINT ck_billing_service_orders_version CHECK (version > 0),
        CONSTRAINT ck_billing_service_orders_expiry
          CHECK (expires_at = created_at + interval '30 minutes'),
        CONSTRAINT ck_billing_service_orders_timestamps CHECK (updated_at >= created_at)
      )
    `);
    await queryRunner.query(`CREATE INDEX ix_billing_service_orders_seller ON billing.service_orders (seller_id, created_at DESC)`);
    await queryRunner.query(`CREATE INDEX ix_billing_service_orders_expiry ON billing.service_orders (expires_at) WHERE application_state = 'PENDING'`);

    await queryRunner.query(`
      CREATE TABLE billing.service_order_items (
        order_id uuid NOT NULL,
        line_no integer NOT NULL,
        product_code text NOT NULL,
        price_version bigint NOT NULL,
        quantity integer NOT NULL DEFAULT 1,
        unit_amount bigint NOT NULL,
        CONSTRAINT pk_billing_service_order_items PRIMARY KEY (order_id, line_no),
        CONSTRAINT fk_billing_service_order_items_order
          FOREIGN KEY (order_id) REFERENCES billing.service_orders(id),
        CONSTRAINT fk_billing_service_order_items_price
          FOREIGN KEY (product_code, price_version)
          REFERENCES billing.service_price_versions(product_code, version),
        CONSTRAINT ck_billing_service_order_items_line CHECK (line_no > 0),
        CONSTRAINT ck_billing_service_order_items_quantity CHECK (quantity = 1),
        CONSTRAINT ck_billing_service_order_items_amount CHECK (unit_amount > 0)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE billing.payment_attempts (
        id uuid CONSTRAINT pk_billing_payment_attempts PRIMARY KEY,
        order_id uuid NOT NULL,
        provider text NOT NULL,
        provider_reference text NOT NULL,
        provider_status text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_billing_payment_attempts_provider_reference
          UNIQUE (provider, provider_reference),
        CONSTRAINT fk_billing_payment_attempts_order
          FOREIGN KEY (order_id) REFERENCES billing.service_orders(id),
        CONSTRAINT ck_billing_payment_attempts_provider CHECK (btrim(provider) <> ''),
        CONSTRAINT ck_billing_payment_attempts_reference CHECK (btrim(provider_reference) <> ''),
        CONSTRAINT ck_billing_payment_attempts_timestamps CHECK (updated_at >= created_at)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE billing.provider_events (
        id uuid CONSTRAINT pk_billing_provider_events PRIMARY KEY,
        provider text NOT NULL,
        merchant_scope text NOT NULL,
        dedup_key text NOT NULL,
        order_id uuid,
        verified_paid_at timestamptz,
        received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        evidence_digest char(64) NOT NULL,
        processing_state text NOT NULL DEFAULT 'RECEIVED',
        CONSTRAINT uq_billing_provider_events_scope
          UNIQUE (provider, merchant_scope, dedup_key),
        CONSTRAINT fk_billing_provider_events_order
          FOREIGN KEY (order_id) REFERENCES billing.service_orders(id),
        CONSTRAINT ck_billing_provider_events_strings
          CHECK (btrim(provider) <> '' AND btrim(merchant_scope) <> '' AND btrim(dedup_key) <> ''),
        CONSTRAINT ck_billing_provider_events_digest
          CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
        CONSTRAINT ck_billing_provider_events_state
          CHECK (processing_state IN ('RECEIVED', 'VERIFIED', 'REJECTED', 'NEEDS_REVIEW', 'PROCESSED'))
      )
    `);
    await queryRunner.query(`CREATE INDEX ix_billing_provider_events_order ON billing.provider_events (order_id) WHERE order_id IS NOT NULL`);

    await queryRunner.query(`
      CREATE TABLE entitlement.entitlements (
        id uuid CONSTRAINT pk_entitlement_entitlements PRIMARY KEY,
        order_id uuid NOT NULL,
        seller_id uuid NOT NULL,
        listing_id uuid NOT NULL,
        auction_id uuid NOT NULL,
        granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL,
        blocked_at timestamptz,
        blocked_reason text,
        version bigint NOT NULL DEFAULT 1,
        CONSTRAINT uq_entitlement_entitlements_order UNIQUE (order_id),
        CONSTRAINT fk_entitlement_entitlements_order
          FOREIGN KEY (order_id) REFERENCES billing.service_orders(id),
        CONSTRAINT fk_entitlement_entitlements_seller
          FOREIGN KEY (seller_id) REFERENCES seller.seller_profiles(id),
        CONSTRAINT fk_entitlement_entitlements_listing
          FOREIGN KEY (listing_id) REFERENCES listing.listings(id),
        CONSTRAINT fk_entitlement_entitlements_auction
          FOREIGN KEY (auction_id) REFERENCES auction.auctions(id),
        CONSTRAINT ck_entitlement_entitlements_expiry
          CHECK (expires_at = granted_at + interval '30 days'),
        CONSTRAINT ck_entitlement_entitlements_blocked
          CHECK ((blocked_at IS NULL AND blocked_reason IS NULL)
              OR (blocked_at IS NOT NULL AND btrim(blocked_reason) <> '')),
        CONSTRAINT ck_entitlement_entitlements_version CHECK (version > 0)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE entitlement.entitlement_usages (
        id uuid CONSTRAINT pk_entitlement_entitlement_usages PRIMARY KEY,
        entitlement_id uuid NOT NULL,
        publication_id uuid NOT NULL,
        consumed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_entitlement_entitlement_usages_entitlement UNIQUE (entitlement_id),
        CONSTRAINT uq_entitlement_entitlement_usages_publication UNIQUE (publication_id),
        CONSTRAINT fk_entitlement_entitlement_usages_entitlement
          FOREIGN KEY (entitlement_id) REFERENCES entitlement.entitlements(id),
        CONSTRAINT fk_entitlement_entitlement_usages_publication
          FOREIGN KEY (publication_id) REFERENCES listing.publications(id)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE integration.command_idempotency (
        id uuid CONSTRAINT pk_integration_command_idempotency PRIMARY KEY,
        actor_id uuid NOT NULL,
        operation text NOT NULL,
        idempotency_key uuid NOT NULL,
        request_hash char(64) NOT NULL,
        result_resource_type text,
        result_resource_id uuid,
        result_payload jsonb,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        completed_at timestamptz,
        CONSTRAINT uq_integration_command_idempotency_scope
          UNIQUE (actor_id, operation, idempotency_key),
        CONSTRAINT fk_integration_command_idempotency_actor
          FOREIGN KEY (actor_id) REFERENCES identity.users(id),
        CONSTRAINT ck_integration_command_idempotency_operation CHECK (btrim(operation) <> ''),
        CONSTRAINT ck_integration_command_idempotency_hash CHECK (request_hash ~ '^[0-9a-f]{64}$'),
        CONSTRAINT ck_integration_command_idempotency_result_reference
          CHECK ((result_resource_type IS NULL) = (result_resource_id IS NULL)),
        CONSTRAINT ck_integration_command_idempotency_completed
          CHECK (completed_at IS NULL OR completed_at >= created_at)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE integration.outbox_events (
        event_id uuid CONSTRAINT pk_integration_outbox_events PRIMARY KEY,
        aggregate_type text NOT NULL,
        aggregate_id uuid NOT NULL,
        aggregate_version bigint NOT NULL,
        event_type text NOT NULL,
        schema_version integer NOT NULL,
        occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        payload jsonb NOT NULL,
        publish_attempts integer NOT NULL DEFAULT 0,
        published_at timestamptz,
        CONSTRAINT ck_integration_outbox_events_strings
          CHECK (btrim(aggregate_type) <> '' AND btrim(event_type) <> ''),
        CONSTRAINT ck_integration_outbox_events_versions
          CHECK (aggregate_version > 0 AND schema_version > 0),
        CONSTRAINT ck_integration_outbox_events_attempts CHECK (publish_attempts >= 0),
        CONSTRAINT ck_integration_outbox_events_published
          CHECK (published_at IS NULL OR published_at >= occurred_at)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_integration_outbox_pending
      ON integration.outbox_events (occurred_at, event_id)
      WHERE published_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE integration.processed_events (
        consumer text NOT NULL,
        event_id uuid NOT NULL,
        processed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT pk_integration_processed_events PRIMARY KEY (consumer, event_id),
        CONSTRAINT ck_integration_processed_events_consumer CHECK (btrim(consumer) <> '')
      )
    `);

    await queryRunner.query(`
      CREATE TABLE integration.audit_logs (
        id uuid CONSTRAINT pk_integration_audit_logs PRIMARY KEY,
        actor_id uuid,
        action text NOT NULL,
        resource_type text NOT NULL,
        resource_id uuid,
        reason text,
        before_data jsonb,
        after_data jsonb,
        occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT fk_integration_audit_logs_actor
          FOREIGN KEY (actor_id) REFERENCES identity.users(id),
        CONSTRAINT ck_integration_audit_logs_strings
          CHECK (btrim(action) <> '' AND btrim(resource_type) <> ''),
        CONSTRAINT ck_integration_audit_logs_reason
          CHECK (reason IS NULL OR btrim(reason) <> '')
      )
    `);
    await queryRunner.query(`CREATE INDEX ix_integration_audit_resource ON integration.audit_logs (resource_type, resource_id, occurred_at DESC)`);

    await queryRunner.query(`
      CREATE TABLE contact.consents (
        user_id uuid NOT NULL,
        consent_type text NOT NULL,
        consent_version bigint NOT NULL,
        granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        withdrawn_at timestamptz,
        CONSTRAINT pk_contact_consents PRIMARY KEY (user_id, consent_type),
        CONSTRAINT fk_contact_consents_user FOREIGN KEY (user_id) REFERENCES identity.users(id),
        CONSTRAINT ck_contact_consents_type
          CHECK (consent_type IN ('SELLER_CONTACT_SHARE', 'BIDDER_CONTACT_SHARE')),
        CONSTRAINT ck_contact_consents_version CHECK (consent_version > 0),
        CONSTRAINT ck_contact_consents_withdrawn
          CHECK (withdrawn_at IS NULL OR withdrawn_at >= granted_at)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE contact.contact_grant_controls (
        id uuid CONSTRAINT pk_contact_contact_grant_controls PRIMARY KEY,
        result_id uuid NOT NULL,
        participant_id uuid NOT NULL,
        direction text NOT NULL,
        state text NOT NULL DEFAULT 'PENDING',
        revoked_at timestamptz,
        revoke_reason text,
        version bigint NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_contact_contact_grant_controls_key
          UNIQUE (result_id, participant_id, direction),
        CONSTRAINT fk_contact_contact_grant_controls_result
          FOREIGN KEY (result_id) REFERENCES auction.auction_results(id),
        CONSTRAINT fk_contact_contact_grant_controls_participant
          FOREIGN KEY (participant_id) REFERENCES identity.users(id),
        CONSTRAINT ck_contact_contact_grant_controls_direction
          CHECK (direction IN ('SELLER_TO_WINNER', 'WINNER_TO_SELLER')),
        CONSTRAINT ck_contact_contact_grant_controls_state
          CHECK (state IN ('PENDING', 'AVAILABLE', 'REVOKED', 'EXPIRED')),
        CONSTRAINT ck_contact_contact_grant_controls_revoke
          CHECK ((revoked_at IS NULL AND revoke_reason IS NULL)
              OR (revoked_at IS NOT NULL AND btrim(revoke_reason) <> '')),
        CONSTRAINT ck_contact_contact_grant_controls_version CHECK (version > 0),
        CONSTRAINT ck_contact_contact_grant_controls_timestamps CHECK (updated_at >= created_at)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE contact.contact_grants (
        id uuid CONSTRAINT pk_contact_contact_grants PRIMARY KEY,
        control_id uuid NOT NULL,
        recipient_id uuid NOT NULL,
        subject_id uuid NOT NULL,
        expires_at timestamptz NOT NULL,
        contact_fixture_reference text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_contact_contact_grants_control UNIQUE (control_id),
        CONSTRAINT fk_contact_contact_grants_control
          FOREIGN KEY (control_id) REFERENCES contact.contact_grant_controls(id),
        CONSTRAINT fk_contact_contact_grants_recipient
          FOREIGN KEY (recipient_id) REFERENCES identity.users(id),
        CONSTRAINT fk_contact_contact_grants_subject
          FOREIGN KEY (subject_id) REFERENCES identity.users(id),
        CONSTRAINT ck_contact_contact_grants_participants CHECK (recipient_id <> subject_id),
        CONSTRAINT ck_contact_contact_grants_expiry CHECK (expires_at > created_at),
        CONSTRAINT ck_contact_contact_grants_reference CHECK (btrim(contact_fixture_reference) <> '')
      )
    `);

    await queryRunner.query(`
      CREATE TABLE notification.notifications (
        id uuid CONSTRAINT pk_notification_notifications PRIMARY KEY,
        recipient_id uuid NOT NULL,
        event_id uuid NOT NULL,
        template_code text NOT NULL,
        status text NOT NULL DEFAULT 'PENDING',
        payload jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_notification_notifications_dedup
          UNIQUE (recipient_id, event_id, template_code),
        CONSTRAINT fk_notification_notifications_recipient
          FOREIGN KEY (recipient_id) REFERENCES identity.users(id),
        CONSTRAINT ck_notification_notifications_template CHECK (btrim(template_code) <> ''),
        CONSTRAINT ck_notification_notifications_status
          CHECK (status IN ('PENDING', 'DELIVERED', 'FAILED', 'CANCELLED')),
        CONSTRAINT ck_notification_notifications_timestamps CHECK (updated_at >= created_at)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE notification.delivery_attempts (
        id uuid CONSTRAINT pk_notification_delivery_attempts PRIMARY KEY,
        notification_id uuid NOT NULL,
        attempt_no integer NOT NULL,
        channel text NOT NULL,
        provider_reference text,
        outcome text NOT NULL,
        attempted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_notification_delivery_attempts_number
          UNIQUE (notification_id, attempt_no),
        CONSTRAINT fk_notification_delivery_attempts_notification
          FOREIGN KEY (notification_id) REFERENCES notification.notifications(id),
        CONSTRAINT ck_notification_delivery_attempts_number CHECK (attempt_no > 0),
        CONSTRAINT ck_notification_delivery_attempts_channel CHECK (btrim(channel) <> ''),
        CONSTRAINT ck_notification_delivery_attempts_outcome CHECK (btrim(outcome) <> '')
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP SCHEMA notification CASCADE`);
    await queryRunner.query(`DROP SCHEMA contact CASCADE`);
    await queryRunner.query(`DROP SCHEMA integration CASCADE`);
    await queryRunner.query(`DROP SCHEMA entitlement CASCADE`);
    await queryRunner.query(`DROP SCHEMA billing CASCADE`);
  }
}
