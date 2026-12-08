import { OrganizationQuotasService } from './organization-quotas.service';

const PERIOD_START = new Date('2026-12-01T00:00:00Z');
const NOW = new Date('2026-12-10T15:00:00Z');
const DAY_START = new Date('2026-12-10T00:00:00Z');

const legacy = { isActive: true, customerStatus: 'PENDING', legacyAiEntitlement: { revokedAt: null } };
const revokedLegacy = {
  isActive: true,
  customerStatus: 'PENDING',
  legacyAiEntitlement: { revokedAt: new Date('2026-12-05T00:00:00Z') },
};
const pilot = { isActive: true, customerStatus: 'PILOT', legacyAiEntitlement: null };

function subject(
  organization: Record<string, unknown>,
  usage: { periodAttempts?: number; dayAttempts?: number; uploads?: number } = {},
) {
  const policy = {
    organizationId: 'org-a',
    enabled: true,
    periodDays: 30,
    uploadLimit: 20,
    dailyUploadLimit: 5,
    maxFileSizeBytes: 10 * 1024 * 1024,
    maxConcurrentExtractions: 1,
    maxImportRows: 500,
    createdAt: PERIOD_START,
    updatedAt: PERIOD_START,
    organization,
  };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    organizationQuota: { findUnique: jest.fn().mockResolvedValue(policy) },
    organization: { findUnique: jest.fn().mockResolvedValue({ timezone: 'UTC', ...organization }) },
    organizationQuotaPeriod: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'period-a',
        organizationId: 'org-a',
        startsAt: PERIOD_START,
        endsAt: new Date('2026-12-31T00:00:00Z'),
        closedAt: null,
      }),
      create: jest.fn(),
      update: jest.fn(),
    },
    organizationQuotaUsage: {
      count: jest.fn().mockResolvedValue(usage.uploads ?? 0),
      create: jest.fn().mockResolvedValue({ id: 'usage-a' }),
    },
    aIJob: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn().mockResolvedValue(null),
      // Calls with a createdAt window count attempts; others count running leases.
      count: jest.fn(async (args: { where: { createdAt?: { gte: Date } } }) => {
        const since = args.where.createdAt?.gte;
        if (!since) return 0;
        return since.getTime() === PERIOD_START.getTime()
          ? (usage.periodAttempts ?? 0)
          : (usage.dayAttempts ?? 0);
      }),
      create: jest.fn().mockResolvedValue({ id: 'job-a' }),
    },
  } as any;
  const prisma = {
    $transaction: jest.fn(async (work: (client: any) => unknown) => work(tx)),
    organizationQuota: tx.organizationQuota,
  } as any;
  return { service: new OrganizationQuotasService(prisma), tx };
}

const acceptedUpload = jest.fn(async () => ({ accepted: true, value: 'stored', documentId: 'doc-a' }));
const extract = (service: OrganizationQuotasService) =>
  service.beginExtraction({ organizationId: 'org-a', documentId: 'doc-a', now: NOW });

describe('AI-only quota accounting for legacy AI organizations', () => {
  it('does not count or limit ordinary uploads for a legacy organization', async () => {
    const { service, tx } = subject(legacy, { uploads: 999 });
    await expect(
      service.withUploadAcceptance(tx, { organizationId: 'org-a', fileSize: 1024, now: NOW }, acceptedUpload),
    ).resolves.toBe('stored');
    expect(tx.organizationQuotaUsage.count).not.toHaveBeenCalled();
    expect(tx.organizationQuotaUsage.create).not.toHaveBeenCalled();
  });

  it('keeps ordinary uploads uncounted after the legacy entitlement is revoked', async () => {
    const { service, tx } = subject(revokedLegacy, { uploads: 999 });
    await expect(
      service.withUploadAcceptance(tx, { organizationId: 'org-a', fileSize: 1024, now: NOW }, acceptedUpload),
    ).resolves.toBe('stored');
    expect(tx.organizationQuotaUsage.create).not.toHaveBeenCalled();
  });

  it('keeps upload-based accounting for paid-pilot organizations', async () => {
    const { service, tx } = subject(pilot, { uploads: 0 });
    await service.withUploadAcceptance(tx, { organizationId: 'org-a', fileSize: 1024, now: NOW }, acceptedUpload);
    expect(tx.organizationQuotaUsage.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ usageType: 'DOCUMENT_UPLOAD' }) }),
    );
    const blocked = subject(pilot, { uploads: 20 });
    await expect(
      blocked.service.withUploadAcceptance(blocked.tx, { organizationId: 'org-a', fileSize: 1024, now: NOW }, acceptedUpload),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'UPLOAD_PERIOD_QUOTA_EXCEEDED' }) });
  });

  it('allows the 20th attempt in a period and the 5th in a day', async () => {
    const { service, tx } = subject(legacy, { periodAttempts: 19, dayAttempts: 4 });
    await expect(extract(service)).resolves.toEqual({ id: 'job-a' });
    expect(tx.aIJob.create).toHaveBeenCalledTimes(1);
  });

  it('rejects the 21st AI extraction attempt in a quota period', async () => {
    const { service, tx } = subject(legacy, { periodAttempts: 20, dayAttempts: 0 });
    await expect(extract(service)).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({ code: 'AI_EXTRACTION_PERIOD_QUOTA_EXCEEDED', limit: 20 }),
    });
    expect(tx.aIJob.create).not.toHaveBeenCalled();
  });

  it('rejects the 6th AI extraction attempt in a day', async () => {
    const { service, tx } = subject(legacy, { periodAttempts: 5, dayAttempts: 5 });
    await expect(extract(service)).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({ code: 'AI_EXTRACTION_DAILY_QUOTA_EXCEEDED', limit: 5 }),
    });
    expect(tx.aIJob.create).not.toHaveBeenCalled();
  });

  it('counts every extraction attempt, including retries and failures, in the period and day windows', async () => {
    const { service, tx } = subject(legacy);
    await extract(service);
    const windows = tx.aIJob.count.mock.calls
      .map(([args]: any[]) => args.where)
      .filter((where: any) => where.createdAt);
    expect(windows).toEqual([
      { organizationId: 'org-a', jobType: 'EXTRACT_ACTIVITY_DATA', createdAt: { gte: PERIOD_START, lte: NOW } },
      { organizationId: 'org-a', jobType: 'EXTRACT_ACTIVITY_DATA', createdAt: { gte: DAY_START, lte: NOW } },
    ]);
    windows.forEach((where: any) => expect(where.status).toBeUndefined());
  });

  it('does not apply attempt limits to paid-pilot organizations', async () => {
    const { service, tx } = subject(pilot, { periodAttempts: 999, dayAttempts: 999 });
    await expect(extract(service)).resolves.toEqual({ id: 'job-a' });
    expect(tx.aIJob.count.mock.calls.some(([args]: any[]) => args.where.createdAt)).toBe(false);
  });

  it('reports AI extraction usage in the quota status of a legacy organization', async () => {
    const { service } = subject(legacy, { periodAttempts: 7, dayAttempts: 2, uploads: 50 });
    const status = await service.getStatus('org-a', NOW);
    expect(status).toMatchObject({
      countedUsage: 'AI_EXTRACTION',
      uploads: { periodLimit: 20, periodUsed: 7, periodRemaining: 13, dailyLimit: 5, dailyUsed: 2, dailyRemaining: 3 },
    });
  });

  it('reports upload usage in the quota status of a paid-pilot organization', async () => {
    const { service } = subject(pilot, { uploads: 4 });
    const status = await service.getStatus('org-a', NOW);
    expect(status).toMatchObject({ countedUsage: 'DOCUMENT_UPLOAD', uploads: { periodUsed: 4 } });
  });
});
