import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AiAuthorizationBasis,
  AiAuthorizationStatus,
  Prisma,
  UserRole,
} from '@prisma/client';
import { AuditLogService } from '../audit-log/audit-log.service';
import type { AuthenticatedUser } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  AI_PROVIDER_OPENAI,
  AI_SCOPE_DOCUMENT_EXTRACTION,
  AI_UNAVAILABLE_MESSAGE,
  LEGACY_AI_CONSENT_MANAGED_MESSAGE,
  LEGACY_AI_CONSENT_UNAVAILABLE_MESSAGE,
  LEGACY_AI_CONSENT_VERSION,
  LEGACY_AI_CUSTOMER_STATUSES,
  LEGACY_AI_DEFAULT_QUOTA,
} from './ai-authorization.constants';
import { AcceptLegacyAiConsentDto } from './dto/accept-legacy-ai-consent.dto';
import { RecordAiAuthorizationDto } from './dto/record-ai-authorization.dto';

const ORGANIZATION_AI_SELECT = {
  isActive: true,
  customerStatus: true,
  legacyAiEntitlement: { select: { revokedAt: true } },
} as const;

type OrganizationAiState = {
  isActive: boolean;
  customerStatus: string;
  legacyAiEntitlement?: { revokedAt: Date | null } | null;
};

type AuthorizationWithOrganization =
  Prisma.OrganizationAiAuthorizationGetPayload<{
    include: {
      organization: {
        select: typeof ORGANIZATION_AI_SELECT;
      };
    };
  }>;

// An organization may use the legacy path only while its one-time entitlement is unrevoked
// and it is still an active, unprovisioned (PENDING or PILOT) organization.
function hasActiveLegacyEntitlement(organization: OrganizationAiState | null | undefined) {
  return Boolean(
    organization &&
    organization.isActive &&
    LEGACY_AI_CUSTOMER_STATUSES.includes(organization.customerStatus) &&
    organization.legacyAiEntitlement &&
    organization.legacyAiEntitlement.revokedAt === null,
  );
}

@Injectable()
export class AiAuthorizationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
  ) {}

  getForAdmin(organizationId: string) {
    return this.prisma.organizationAiAuthorization.findUnique({
      where: { organizationId },
    });
  }

  async getCustomerStatus(organizationId: string) {
    const authorization = await this.findAuthorization(organizationId);
    const enabled = this.isValidAuthorization(
      authorization,
      new Date(),
      AI_PROVIDER_OPENAI,
      AI_SCOPE_DOCUMENT_EXTRACTION,
    );
    const legacyConsentAvailable = authorization
      ? false
      : hasActiveLegacyEntitlement(
          await this.prisma.organization.findUnique({
            where: { id: organizationId },
            select: ORGANIZATION_AI_SELECT,
          }),
        );
    return {
      enabled,
      status: authorization?.status ?? 'NOT_CONFIGURED',
      basis: authorization?.basis ?? null,
      legacyConsentAvailable,
      provider: authorization?.provider ?? AI_PROVIDER_OPENAI,
      processingScope:
        authorization?.processingScope ?? AI_SCOPE_DOCUMENT_EXTRACTION,
      effectiveAt: authorization?.effectiveAt ?? null,
      expiresAt: authorization?.expiresAt ?? null,
      withdrawnAt: authorization?.withdrawnAt ?? null,
    };
  }

  async recordDecision(
    organizationId: string,
    verifiedById: string,
    dto: RecordAiAuthorizationDto,
  ) {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, isActive: true, customerStatus: true },
    });
    if (!organization) throw new NotFoundException('Organization not found.');
    if (
      dto.status === AiAuthorizationStatus.ENABLED &&
      (!organization.isActive || organization.customerStatus !== 'ACTIVE')
    ) {
      throw new ConflictException(
        'AI document extraction can only be authorized for an active customer organization.',
      );
    }

    const effectiveAt = new Date(dto.effectiveAt);
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    if (expiresAt && expiresAt <= effectiveAt) {
      throw new BadRequestException('Authorization expiry must be after its effective time.');
    }

    return this.prisma.$transaction(async (tx) => {
      const previous = await tx.organizationAiAuthorization.findUnique({
        where: { organizationId },
      });
      const authorization = await tx.organizationAiAuthorization.upsert({
        where: { organizationId },
        create: {
          organizationId,
          status: dto.status,
          consentVersion: dto.consentVersion.trim(),
          provider: dto.provider,
          processingScope: dto.processingScope,
          evidenceReference: dto.evidenceReference.trim(),
          authorizedRepresentativeReference:
            dto.authorizedRepresentativeReference.trim(),
          verifiedById,
          verifiedAt: new Date(),
          effectiveAt,
          expiresAt,
          basis: AiAuthorizationBasis.CUSTOMER_AUTHORIZATION,
        },
        update: {
          status: dto.status,
          consentVersion: dto.consentVersion.trim(),
          provider: dto.provider,
          processingScope: dto.processingScope,
          evidenceReference: dto.evidenceReference.trim(),
          authorizedRepresentativeReference:
            dto.authorizedRepresentativeReference.trim(),
          verifiedById,
          verifiedAt: new Date(),
          effectiveAt,
          expiresAt,
          withdrawnAt: null,
          withdrawalReference: null,
          basis: AiAuthorizationBasis.CUSTOMER_AUTHORIZATION,
        },
      });

      await this.auditLog.log(
        {
          organizationId,
          userId: verifiedById,
          action: 'AI_AUTHORIZATION_RECORDED',
          entityType: 'OrganizationAiAuthorization',
          entityId: organizationId,
          description: 'Organization AI processing election recorded by a platform administrator.',
          oldValue: previous
            ? {
                status: previous.status,
                consentVersion: previous.consentVersion,
                provider: previous.provider,
                processingScope: previous.processingScope,
              }
            : null,
          newValue: {
            status: authorization.status,
            consentVersion: authorization.consentVersion,
            provider: authorization.provider,
            processingScope: authorization.processingScope,
            evidenceReferencePresent: Boolean(authorization.evidenceReference),
            authorizedRepresentativeReferencePresent: Boolean(
              authorization.authorizedRepresentativeReference,
            ),
          },
        },
        tx,
      );

      return authorization;
    });
  }

  async withdraw(
    organizationId: string,
    verifiedById: string,
    withdrawalReference: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const previous = await tx.organizationAiAuthorization.findUnique({
        where: { organizationId },
      });
      if (!previous) throw new NotFoundException('AI authorization record not found.');
      if (previous.status === AiAuthorizationStatus.WITHDRAWN) return previous;

      const authorization = await tx.organizationAiAuthorization.update({
        where: { organizationId },
        data: {
          status: AiAuthorizationStatus.WITHDRAWN,
          withdrawnAt: new Date(),
          withdrawalReference: withdrawalReference.trim(),
        },
      });
      // Withdrawing a self-service legacy consent also ends the organization's eligibility,
      // so it cannot simply be consented again.
      if (previous.basis === AiAuthorizationBasis.LEGACY_SELF_SERVICE) {
        await tx.organizationLegacyAiEntitlement.updateMany({
          where: { organizationId, revokedAt: null },
          data: {
            revokedAt: authorization.withdrawnAt ?? new Date(),
            revocationReference: withdrawalReference.trim(),
          },
        });
      }

      await this.auditLog.log(
        {
          organizationId,
          userId: verifiedById,
          action: 'AI_AUTHORIZATION_WITHDRAWN',
          entityType: 'OrganizationAiAuthorization',
          entityId: organizationId,
          description: 'Organization AI processing authorization withdrawn.',
          oldValue: {
            status: previous.status,
            consentVersion: previous.consentVersion,
            provider: previous.provider,
            processingScope: previous.processingScope,
          },
          newValue: {
            status: authorization.status,
            consentVersion: authorization.consentVersion,
            provider: authorization.provider,
            processingScope: authorization.processingScope,
            withdrawalReferencePresent: Boolean(authorization.withdrawalReference),
            basis: previous.basis,
          },
        },
        tx,
      );

      return authorization;
    });
  }

  // In-app consent by a user of a legacy organization. Creates the organization's AI
  // authorization (synthetic data only) and, if it has no quota policy, the legacy default
  // quota. Never re-enables an authorization that exists for any other reason.
  async acceptLegacyConsent(user: AuthenticatedUser, dto: AcceptLegacyAiConsentDto) {
    if (dto.consentVersion !== LEGACY_AI_CONSENT_VERSION || dto.acknowledged !== true) {
      throw new BadRequestException('The current AI consent must be acknowledged.');
    }
    const platformRole = user.platformRole ?? user.role;
    const accountType = String(user.accountType ?? 'CUSTOMER').trim().toUpperCase();
    if (platformRole === UserRole.ADMIN || accountType === 'PILOT_REVIEWER') {
      throw new ForbiddenException(LEGACY_AI_CONSENT_UNAVAILABLE_MESSAGE);
    }
    const organizationId = user.organizationId;
    if (!organizationId) throw new ForbiddenException(LEGACY_AI_CONSENT_UNAVAILABLE_MESSAGE);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
      const existing = await tx.organizationAiAuthorization.findUnique({
        where: { organizationId },
        include: { organization: { select: ORGANIZATION_AI_SELECT } },
      });
      if (existing) {
        if (
          existing.basis === AiAuthorizationBasis.LEGACY_SELF_SERVICE &&
          this.isValidAuthorization(
            existing,
            new Date(),
            AI_PROVIDER_OPENAI,
            AI_SCOPE_DOCUMENT_EXTRACTION,
          )
        ) {
          return existing;
        }
        throw new ConflictException(LEGACY_AI_CONSENT_MANAGED_MESSAGE);
      }

      const organization = await tx.organization.findUnique({
        where: { id: organizationId },
        select: ORGANIZATION_AI_SELECT,
      });
      if (!hasActiveLegacyEntitlement(organization)) {
        throw new ForbiddenException(LEGACY_AI_CONSENT_UNAVAILABLE_MESSAGE);
      }

      const now = new Date();
      const authorization = await tx.organizationAiAuthorization.create({
        data: {
          organizationId,
          status: AiAuthorizationStatus.ENABLED,
          basis: AiAuthorizationBasis.LEGACY_SELF_SERVICE,
          consentVersion: LEGACY_AI_CONSENT_VERSION,
          provider: AI_PROVIDER_OPENAI,
          processingScope: AI_SCOPE_DOCUMENT_EXTRACTION,
          evidenceReference: `in-app-acceptance:${user.id}:${now.toISOString()}`,
          authorizedRepresentativeReference: `user:${user.id}`,
          verifiedById: user.id,
          verifiedAt: now,
          effectiveAt: now,
          expiresAt: null,
        },
        include: { organization: { select: ORGANIZATION_AI_SELECT } },
      });

      await this.auditLog.log(
        {
          organizationId,
          userId: user.id,
          action: 'AI_AUTHORIZATION_RECORDED',
          entityType: 'OrganizationAiAuthorization',
          entityId: organizationId,
          description:
            'Organization AI processing consent recorded in-app for a legacy organization (synthetic or test documents only).',
          oldValue: null,
          newValue: {
            status: authorization.status,
            basis: authorization.basis,
            consentVersion: authorization.consentVersion,
            provider: authorization.provider,
            processingScope: authorization.processingScope,
            acceptedByUserId: user.id,
          },
        },
        tx,
      );

      const quota = await tx.organizationQuota.findUnique({ where: { organizationId } });
      if (!quota) {
        const policy = await tx.organizationQuota.create({
          data: { organizationId, ...LEGACY_AI_DEFAULT_QUOTA },
        });
        await tx.organizationQuotaPeriod.create({
          data: {
            organizationId,
            startsAt: now,
            endsAt: new Date(now.getTime() + policy.periodDays * 24 * 60 * 60 * 1000),
          },
        });
        await this.auditLog.log(
          {
            organizationId,
            userId: user.id,
            action: 'ORGANIZATION_QUOTA_CONFIGURED',
            entityType: 'OrganizationQuota',
            entityId: organizationId,
            description: 'Applied the legacy AI default quota at consent.',
            oldValue: null,
            newValue: { ...LEGACY_AI_DEFAULT_QUOTA },
          },
          tx,
        );
      }

      return authorization;
    });
  }

  async assertProviderRequestAllowed(
    organizationId: string,
    provider = AI_PROVIDER_OPENAI,
    processingScope = AI_SCOPE_DOCUMENT_EXTRACTION,
  ) {
    const authorization = await this.findAuthorization(organizationId);
    const now = new Date();
    if (!this.isValidAuthorization(authorization, now, provider, processingScope)) {
      this.deny();
    }

    return authorization;
  }

  private deny(): never {
    throw new ForbiddenException(AI_UNAVAILABLE_MESSAGE);
  }

  private findAuthorization(organizationId: string) {
    return this.prisma.organizationAiAuthorization.findUnique({
      where: { organizationId },
      include: {
        organization: {
          select: ORGANIZATION_AI_SELECT,
        },
      },
    });
  }

  private isValidAuthorization(
    authorization: AuthorizationWithOrganization | null,
    now: Date,
    provider: string,
    processingScope: string,
  ) {
    return Boolean(
      authorization &&
      authorization.organization.isActive &&
      // A customer authorization covers an ACTIVE organization. A legacy self-service consent
      // never does: it stays valid only while the legacy entitlement is unrevoked and the
      // organization is still PENDING or PILOT. Provisioning to ACTIVE therefore ends legacy AI
      // until a customer authorization is recorded, and a revoked entitlement stays revoked.
      ((authorization.basis !== AiAuthorizationBasis.LEGACY_SELF_SERVICE &&
        authorization.organization.customerStatus === 'ACTIVE') ||
        (authorization.basis === AiAuthorizationBasis.LEGACY_SELF_SERVICE &&
          hasActiveLegacyEntitlement(authorization.organization))) &&
      authorization.status === AiAuthorizationStatus.ENABLED &&
      authorization.provider === provider &&
      authorization.processingScope === processingScope &&
      authorization.consentVersion.trim() &&
      authorization.evidenceReference.trim() &&
      authorization.authorizedRepresentativeReference.trim() &&
      authorization.verifiedById.trim() &&
      authorization.verifiedAt <= now &&
      authorization.effectiveAt <= now &&
      (authorization.expiresAt === null || authorization.expiresAt > now) &&
      authorization.withdrawnAt === null,
    );
  }
}
