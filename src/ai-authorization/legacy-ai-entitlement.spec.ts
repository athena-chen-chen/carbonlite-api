import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { OrganizationAiAuthorizationController } from './ai-authorization.controller';
import { AiAuthorizationService } from './ai-authorization.service';
import {
  AI_PROVIDER_OPENAI,
  AI_SCOPE_DOCUMENT_EXTRACTION,
  LEGACY_AI_CONSENT_VERSION,
  LEGACY_AI_DEFAULT_QUOTA,
} from './ai-authorization.constants';

const NOW = new Date('2026-12-08T12:00:00.000Z');

type OrgState = {
  isActive: boolean;
  customerStatus: string;
  legacyAiEntitlement: { revokedAt: Date | null } | null;
};

function legacyOrg(overrides: Partial<OrgState> = {}): OrgState {
  return {
    isActive: true,
    customerStatus: 'PENDING',
    legacyAiEntitlement: { revokedAt: null },
    ...overrides,
  };
}

function legacyAuthorization(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: 'org-legacy',
    status: 'ENABLED',
    basis: 'LEGACY_SELF_SERVICE',
    consentVersion: LEGACY_AI_CONSENT_VERSION,
    provider: AI_PROVIDER_OPENAI,
    processingScope: AI_SCOPE_DOCUMENT_EXTRACTION,
    evidenceReference: 'in-app-acceptance:user-a:2026-12-08T11:00:00.000Z',
    authorizedRepresentativeReference: 'user:user-a',
    verifiedById: 'user-a',
    verifiedAt: new Date('2026-12-08T11:00:00.000Z'),
    effectiveAt: new Date('2026-12-08T11:00:00.000Z'),
    expiresAt: null,
    withdrawnAt: null,
    withdrawalReference: null,
    createdAt: new Date('2026-12-08T11:00:00.000Z'),
    updatedAt: new Date('2026-12-08T11:00:00.000Z'),
    organization: legacyOrg(),
    ...overrides,
  };
}

function customerUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-a',
    email: 'legacy-user@example.test',
    organizationId: 'org-legacy',
    organizationName: 'Legacy Org',
    role: UserRole.USER,
    platformRole: UserRole.USER,
    membershipRole: null,
    accountType: 'CUSTOMER',
    ...overrides,
  };
}

const consent = { consentVersion: LEGACY_AI_CONSENT_VERSION, acknowledged: true };

function subject(options: {
  authorization?: unknown;
  organization?: OrgState | null;
  quota?: unknown;
} = {}) {
  const authorization = options.authorization ?? null;
  const organization = options.organization === undefined ? legacyOrg() : options.organization;
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ locked: 1 }]),
    organizationAiAuthorization: {
      findUnique: jest.fn().mockResolvedValue(authorization),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        ...data,
        withdrawnAt: null,
        withdrawalReference: null,
        organization,
      })),
      upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        ...(authorization as Record<string, unknown>),
        ...data,
      })),
    },
    organization: { findUnique: jest.fn().mockResolvedValue(organization) },
    organizationLegacyAiEntitlement: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    organizationQuota: {
      findUnique: jest.fn().mockResolvedValue(options.quota ?? null),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    },
    organizationQuotaPeriod: { create: jest.fn() },
    auditLog: { create: jest.fn() },
  };
  const prisma = {
    organizationAiAuthorization: { findUnique: jest.fn().mockResolvedValue(authorization) },
    organization: {
      findUnique: jest.fn(async (args: { select?: unknown }) =>
        args?.select ? organization : { id: 'org-legacy', ...organization },
      ),
    },
    $transaction: jest.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
  };
  const auditLog = { log: jest.fn() };
  const service = new AiAuthorizationService(prisma as never, auditLog as never);
  return { service, prisma, tx, auditLog };
}

describe('legacy AI entitlement: provider gate', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
  });
  afterEach(() => jest.useRealTimers());

  it.each([
    ['legacy PENDING organization with consent', legacyAuthorization()],
    ['legacy PILOT organization with consent', legacyAuthorization({ organization: legacyOrg({ customerStatus: 'PILOT' }) })],
  ])('allows a %s', async (_name, record) => {
    const { service } = subject({ authorization: record });
    await expect(service.assertProviderRequestAllowed('org-legacy')).resolves.toBe(record);
  });

  it.each([
    ['revoked entitlement', legacyAuthorization({ organization: legacyOrg({ legacyAiEntitlement: { revokedAt: new Date('2026-12-08T11:30:00.000Z') } }) })],
    ['missing entitlement', legacyAuthorization({ organization: legacyOrg({ legacyAiEntitlement: null }) })],
    ['suspended organization', legacyAuthorization({ organization: legacyOrg({ customerStatus: 'SUSPENDED' }) })],
    ['demo organization', legacyAuthorization({ organization: legacyOrg({ customerStatus: 'DEMO' }) })],
    ['inactive organization', legacyAuthorization({ organization: legacyOrg({ isActive: false }) })],
    ['withdrawn legacy consent', legacyAuthorization({ status: 'WITHDRAWN', withdrawnAt: new Date('2026-12-08T11:30:00.000Z') })],
    ['expired legacy consent', legacyAuthorization({ expiresAt: new Date('2026-12-08T11:30:00.000Z') })],
    ['customer-basis record on a PENDING organization (unchanged rule)', legacyAuthorization({ basis: 'CUSTOMER_AUTHORIZATION' })],
    ['entitlement without any consent record', null],
  ])('denies a %s', async (_name, record) => {
    const { service } = subject({ authorization: record });
    await expect(service.assertProviderRequestAllowed('org-legacy')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('keeps the ACTIVE customer path unchanged', async () => {
    const record = legacyAuthorization({
      basis: 'CUSTOMER_AUTHORIZATION',
      organization: { isActive: true, customerStatus: 'ACTIVE', legacyAiEntitlement: null },
    });
    const { service } = subject({ authorization: record });
    await expect(service.assertProviderRequestAllowed('org-legacy')).resolves.toBe(record);
  });

  it('keeps the ACTIVE customer path for an organization that also holds a legacy entitlement', async () => {
    const record = legacyAuthorization({
      basis: 'CUSTOMER_AUTHORIZATION',
      organization: legacyOrg({ customerStatus: 'ACTIVE', legacyAiEntitlement: { revokedAt: new Date('2026-12-08T11:30:00.000Z') } }),
    });
    const { service } = subject({ authorization: record });
    await expect(service.assertProviderRequestAllowed('org-legacy')).resolves.toBe(record);
  });

  // B-7: provisioning a legacy organization to ACTIVE changes only the organization. A legacy
  // self-service consent must not become a customer authorization, and a revoked entitlement
  // must stay revoked.
  it.each([
    ['unrevoked legacy consent', { revokedAt: null }],
    ['legacy consent revoked by the kill switch', { revokedAt: new Date('2026-12-08T11:30:00.000Z') }],
    ['legacy consent without an entitlement row', null],
  ])('denies an ACTIVE organization whose only authorization is an %s', async (_name, entitlement) => {
    const record = legacyAuthorization({
      organization: legacyOrg({ customerStatus: 'ACTIVE', legacyAiEntitlement: entitlement }),
    });
    const { service } = subject({ authorization: record });
    await expect(service.assertProviderRequestAllowed('org-legacy')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('reports AI as not enabled for an ACTIVE organization with only a legacy consent', async () => {
    const record = legacyAuthorization({
      organization: legacyOrg({ customerStatus: 'ACTIVE' }),
    });
    const { service } = subject({ authorization: record, organization: legacyOrg({ customerStatus: 'ACTIVE' }) });
    await expect(service.getCustomerStatus('org-legacy')).resolves.toEqual(
      expect.objectContaining({ enabled: false, legacyConsentAvailable: false }),
    );
  });
});

describe('legacy AI entitlement: customer status', () => {
  it('offers consent to an eligible organization without an authorization', async () => {
    const { service } = subject();
    await expect(service.getCustomerStatus('org-legacy')).resolves.toMatchObject({
      enabled: false,
      status: 'NOT_CONFIGURED',
      basis: null,
      legacyConsentAvailable: true,
    });
  });

  it.each([
    ['a new organization (no entitlement)', legacyOrg({ legacyAiEntitlement: null })],
    ['a revoked entitlement', legacyOrg({ legacyAiEntitlement: { revokedAt: new Date('2026-12-01T00:00:00.000Z') } })],
    ['a suspended organization', legacyOrg({ customerStatus: 'SUSPENDED' })],
    ['an ACTIVE customer organization', legacyOrg({ customerStatus: 'ACTIVE' })],
  ])('does not offer consent to %s', async (_name, organization) => {
    const { service } = subject({ organization });
    await expect(service.getCustomerStatus('org-legacy')).resolves.toMatchObject({
      legacyConsentAvailable: false,
    });
  });

  it('does not offer consent once any authorization exists', async () => {
    const { service, prisma } = subject({
      authorization: legacyAuthorization({ status: 'WITHDRAWN', withdrawnAt: new Date('2026-12-08T11:00:00.000Z') }),
    });
    await expect(service.getCustomerStatus('org-legacy')).resolves.toMatchObject({
      enabled: false,
      status: 'WITHDRAWN',
      basis: 'LEGACY_SELF_SERVICE',
      legacyConsentAvailable: false,
    });
    expect(prisma.organization.findUnique).not.toHaveBeenCalled();
  });
});

describe('legacy AI entitlement: in-app consent', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
  });
  afterEach(() => jest.useRealTimers());

  it('records a synthetic-only legacy authorization, audit entry and default quota', async () => {
    const { service, tx, auditLog } = subject();
    const result = await service.acceptLegacyConsent(customerUser() as never, consent);

    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.organizationAiAuthorization.create).toHaveBeenCalledWith(expect.objectContaining({
      data: {
        organizationId: 'org-legacy',
        status: 'ENABLED',
        basis: 'LEGACY_SELF_SERVICE',
        consentVersion: 'legacy-ai-synthetic-v1',
        provider: AI_PROVIDER_OPENAI,
        processingScope: AI_SCOPE_DOCUMENT_EXTRACTION,
        evidenceReference: `in-app-acceptance:user-a:${NOW.toISOString()}`,
        authorizedRepresentativeReference: 'user:user-a',
        verifiedById: 'user-a',
        verifiedAt: NOW,
        effectiveAt: NOW,
        expiresAt: null,
      },
    }));
    expect(result).toMatchObject({ status: 'ENABLED', basis: 'LEGACY_SELF_SERVICE' });
    expect(auditLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-legacy',
        userId: 'user-a',
        action: 'AI_AUTHORIZATION_RECORDED',
        newValue: expect.objectContaining({
          basis: 'LEGACY_SELF_SERVICE',
          consentVersion: 'legacy-ai-synthetic-v1',
          acceptedByUserId: 'user-a',
        }),
      }),
      tx,
    );
    expect(tx.organizationQuota.create).toHaveBeenCalledWith({
      data: { organizationId: 'org-legacy', ...LEGACY_AI_DEFAULT_QUOTA },
    });
    expect(tx.organizationQuotaPeriod.create).toHaveBeenCalledWith({
      data: {
        organizationId: 'org-legacy',
        startsAt: NOW,
        endsAt: new Date('2027-01-07T12:00:00.000Z'),
      },
    });
    expect(auditLog.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ORGANIZATION_QUOTA_CONFIGURED' }),
      tx,
    );
  });

  it('keeps an existing quota policy unchanged', async () => {
    const { service, tx } = subject({ quota: { organizationId: 'org-legacy', enabled: false } });
    await service.acceptLegacyConsent(customerUser() as never, consent);
    expect(tx.organizationQuota.create).not.toHaveBeenCalled();
    expect(tx.organizationQuotaPeriod.create).not.toHaveBeenCalled();
  });

  it('is idempotent when the organization already has a valid legacy consent', async () => {
    const existing = legacyAuthorization();
    const { service, tx, auditLog } = subject({ authorization: existing });
    await expect(service.acceptLegacyConsent(customerUser() as never, consent)).resolves.toBe(existing);
    expect(tx.organizationAiAuthorization.create).not.toHaveBeenCalled();
    expect(auditLog.log).not.toHaveBeenCalled();
  });

  it.each([
    ['an admin-recorded customer authorization', legacyAuthorization({ basis: 'CUSTOMER_AUTHORIZATION', organization: legacyOrg({ customerStatus: 'ACTIVE' }) })],
    ['an admin-disabled record', legacyAuthorization({ basis: 'CUSTOMER_AUTHORIZATION', status: 'DISABLED' })],
    ['a withdrawn legacy consent', legacyAuthorization({ status: 'WITHDRAWN', withdrawnAt: new Date('2026-12-08T11:30:00.000Z') })],
  ])('never re-enables %s', async (_name, existing) => {
    const { service, tx } = subject({ authorization: existing });
    await expect(service.acceptLegacyConsent(customerUser() as never, consent)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.organizationAiAuthorization.create).not.toHaveBeenCalled();
  });

  it.each([
    ['a new organization without an entitlement', legacyOrg({ legacyAiEntitlement: null })],
    ['a revoked entitlement', legacyOrg({ legacyAiEntitlement: { revokedAt: new Date('2026-12-01T00:00:00.000Z') } })],
    ['a suspended organization', legacyOrg({ customerStatus: 'SUSPENDED' })],
    ['a demo organization', legacyOrg({ customerStatus: 'DEMO' })],
    ['an inactive organization', legacyOrg({ isActive: false })],
  ])('refuses %s', async (_name, organization) => {
    const { service, tx } = subject({ organization });
    await expect(service.acceptLegacyConsent(customerUser() as never, consent)).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.organizationAiAuthorization.create).not.toHaveBeenCalled();
  });

  it.each([
    ['a platform administrator', customerUser({ role: UserRole.ADMIN, platformRole: UserRole.ADMIN })],
    ['a pilot reviewer', customerUser({ accountType: 'PILOT_REVIEWER' })],
  ])('refuses %s before touching the database', async (_name, user) => {
    const { service, prisma } = subject();
    await expect(service.acceptLegacyConsent(user as never, consent)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['a different consent version', { consentVersion: 'legacy-ai-real-v1', acknowledged: true }],
    ['an unacknowledged consent', { consentVersion: LEGACY_AI_CONSENT_VERSION, acknowledged: false }],
  ])('rejects %s', async (_name, dto) => {
    const { service, prisma } = subject();
    await expect(service.acceptLegacyConsent(customerUser() as never, dto)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('acts only on the signed-in user organization', async () => {
    const { service, tx } = subject();
    await service.acceptLegacyConsent(customerUser({ organizationId: 'org-own' }) as never, consent);
    expect(tx.organizationAiAuthorization.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org-own' } }),
    );
    expect(tx.organization.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'org-own' } }),
    );
    expect(tx.organizationAiAuthorization.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ organizationId: 'org-own' }) }),
    );
  });
});

describe('legacy AI entitlement: withdrawal and admin decisions', () => {
  it('revokes the entitlement when a legacy consent is withdrawn', async () => {
    const { service, tx } = subject({ authorization: legacyAuthorization() });
    await service.withdraw('org-legacy', 'platform-admin-a', ' support ticket 12 ');
    expect(tx.organizationLegacyAiEntitlement.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-legacy', revokedAt: null },
      data: { revokedAt: expect.any(Date), revocationReference: 'support ticket 12' },
    });
  });

  it('leaves entitlements alone when a customer authorization is withdrawn', async () => {
    const { service, tx } = subject({
      authorization: legacyAuthorization({ basis: 'CUSTOMER_AUTHORIZATION' }),
    });
    await service.withdraw('org-legacy', 'platform-admin-a', 'ref');
    expect(tx.organizationLegacyAiEntitlement.updateMany).not.toHaveBeenCalled();
  });

  it('records admin decisions with the customer authorization basis', async () => {
    const { service, tx, prisma } = subject({ authorization: legacyAuthorization() });
    prisma.organization.findUnique.mockResolvedValue({ id: 'org-legacy', isActive: true, customerStatus: 'ACTIVE' } as never);
    await service.recordDecision('org-legacy', 'platform-admin-a', {
      status: 'ENABLED',
      consentVersion: 'customer-v1',
      provider: AI_PROVIDER_OPENAI,
      processingScope: AI_SCOPE_DOCUMENT_EXTRACTION,
      evidenceReference: 'evidence',
      authorizedRepresentativeReference: 'rep',
      effectiveAt: '2026-12-08T00:00:00.000Z',
    });
    const call = tx.organizationAiAuthorization.upsert.mock.calls[0][0] as {
      create: { basis: string };
      update: { basis: string };
    };
    expect(call.create.basis).toBe('CUSTOMER_AUTHORIZATION');
    expect(call.update.basis).toBe('CUSTOMER_AUTHORIZATION');
  });
});

describe('legacy AI consent endpoint', () => {
  it('passes only the signed-in user and returns the refreshed status', async () => {
    const service = {
      acceptLegacyConsent: jest.fn().mockResolvedValue({}),
      getCustomerStatus: jest.fn().mockResolvedValue({ enabled: true }),
    };
    const controller = new OrganizationAiAuthorizationController(service as never);
    const user = customerUser();
    await expect(controller.acceptLegacyConsent(user as never, consent)).resolves.toEqual({ enabled: true });
    expect(service.acceptLegacyConsent).toHaveBeenCalledWith(user, consent);
    expect(service.getCustomerStatus).toHaveBeenCalledWith('org-legacy');
  });
});
