-- Legacy AI entitlement (synthetic-data consent). Additive only: the previous release ignores
-- the new column and table, so redeploying it needs no down-migration.

CREATE TYPE "AiAuthorizationBasis" AS ENUM ('CUSTOMER_AUTHORIZATION', 'LEGACY_SELF_SERVICE');

ALTER TABLE "OrganizationAiAuthorization"
  ADD COLUMN "basis" "AiAuthorizationBasis" NOT NULL DEFAULT 'CUSTOMER_AUTHORIZATION';

CREATE TABLE "OrganizationLegacyAiEntitlement" (
    "organizationId" TEXT NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "cutoffAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revocationReference" TEXT,

    CONSTRAINT "OrganizationLegacyAiEntitlement_pkey" PRIMARY KEY ("organizationId")
);

ALTER TABLE "OrganizationLegacyAiEntitlement"
ADD CONSTRAINT "OrganizationLegacyAiEntitlement_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One-time eligibility backfill. An organization is eligible only if, now:
--   * it was created before the AI authorization policy migration finished (the cutoff);
--   * it is active and its customer status is PENDING or PILOT (never SUSPENDED, DEMO or ACTIVE);
--   * no AI authorization row exists (admin-disabled or withdrawn organizations stay revoked);
--   * it has at least one active user who is neither a platform admin nor a pilot reviewer.
-- If the cutoff migration is not recorded, nothing is inserted.
DO $$
DECLARE
  cutoff TIMESTAMP(3);
  inserted INTEGER;
BEGIN
  SELECT "finished_at" INTO cutoff
  FROM "_prisma_migrations"
  WHERE "migration_name" = '20261106180000_add_organization_ai_authorization'
    AND "finished_at" IS NOT NULL
    AND "rolled_back_at" IS NULL
  ORDER BY "finished_at" ASC
  LIMIT 1;

  IF cutoff IS NULL THEN
    RAISE NOTICE 'legacy_ai_entitlement: cutoff migration not found; no organizations made eligible';
    RETURN;
  END IF;

  INSERT INTO "OrganizationLegacyAiEntitlement" ("organizationId", "policyVersion", "cutoffAt")
  SELECT o."id", 'legacy-ai-v1', cutoff
  FROM "Organization" o
  WHERE o."createdAt" < cutoff
    AND o."isActive" = true
    AND o."customerStatus" IN ('PENDING', 'PILOT')
    AND NOT EXISTS (
      SELECT 1 FROM "OrganizationAiAuthorization" a WHERE a."organizationId" = o."id"
    )
    AND EXISTS (
      SELECT 1 FROM "User" u
      WHERE u."organizationId" = o."id"
        AND u."isActive" = true
        AND u."role" <> 'ADMIN'
        AND COALESCE(u."accountType", 'CUSTOMER') <> 'PILOT_REVIEWER'
    )
  ON CONFLICT ("organizationId") DO NOTHING;

  GET DIAGNOSTICS inserted = ROW_COUNT;
  RAISE NOTICE 'legacy_ai_entitlement: cutoff %, organizations made eligible: %', cutoff, inserted;
END $$;
