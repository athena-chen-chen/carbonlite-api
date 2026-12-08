import { OrganizationQuotasService } from './organization-quotas.service';

function policy(organization: Record<string, unknown>) {
  return {
    organizationId: 'org-a',
    enabled: true,
    periodDays: 30,
    uploadLimit: 20,
    dailyUploadLimit: 5,
    maxFileSizeBytes: 10 * 1024 * 1024,
    maxConcurrentExtractions: 1,
    maxImportRows: 500,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    organization,
  };
}

function subject(organization: Record<string, unknown>) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    organizationQuota: { findUnique: jest.fn().mockResolvedValue(policy(organization)) },
    aIJob: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({ id: 'job-a' }),
    },
  } as any;
  const prisma = {
    $transaction: jest.fn(async (work: (client: any) => unknown) => work(tx)),
    organizationQuota: tx.organizationQuota,
  } as any;
  return { service: new OrganizationQuotasService(prisma), tx };
}

describe('quota admission for legacy AI organizations', () => {
  it('admits a PENDING organization with an unrevoked legacy entitlement and applies limits', async () => {
    const { service } = subject({
      isActive: true,
      customerStatus: 'PENDING',
      legacyAiEntitlement: { revokedAt: null },
    });
    await expect(service.assertImportRows('org-a', 500)).resolves.toBeUndefined();
    await expect(service.assertImportRows('org-a', 501)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'IMPORT_ROW_QUOTA_EXCEEDED' }),
    });
  });

  it('enforces the legacy concurrency limit of one extraction', async () => {
    const { service, tx } = subject({
      isActive: true,
      customerStatus: 'PENDING',
      legacyAiEntitlement: { revokedAt: null },
    });
    await expect(service.beginExtraction({ organizationId: 'org-a', documentId: 'doc-a' })).resolves.toBeTruthy();
    tx.aIJob.count.mockResolvedValue(1);
    await expect(service.beginExtraction({ organizationId: 'org-a', documentId: 'doc-b' })).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'EXTRACTION_CONCURRENCY_EXCEEDED' }),
    });
  });

  it.each([
    ['a PENDING organization without an entitlement', { isActive: true, customerStatus: 'PENDING', legacyAiEntitlement: null }],
    ['a PENDING organization with a revoked entitlement', { isActive: true, customerStatus: 'PENDING', legacyAiEntitlement: { revokedAt: new Date('2026-12-02T00:00:00Z') } }],
    ['a suspended organization even with an entitlement', { isActive: true, customerStatus: 'SUSPENDED', legacyAiEntitlement: { revokedAt: null } }],
    ['an inactive organization even with an entitlement', { isActive: false, customerStatus: 'PENDING', legacyAiEntitlement: { revokedAt: null } }],
  ])('still blocks %s', async (_name, organization) => {
    const { service } = subject(organization);
    await expect(service.assertImportRows('org-a', 1)).rejects.toThrow('Organization access is unavailable');
  });
});
