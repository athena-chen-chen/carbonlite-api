import { ActivityTrackingService } from '../activity-tracking/activity-tracking.service';
import { OrganizationQuotasService } from '../organization-quotas/organization-quotas.service';
import { PrismaService } from '../prisma/prisma.service';
import { SaveSpreadsheetReviewRowsDto } from './dto/save-spreadsheet-review-rows.dto';
import {
  SPREADSHEET_REVIEW_ROWS_TRANSACTION_OPTIONS,
  SpreadsheetImportService,
} from './spreadsheet-import.service';

// Prisma's default interactive-transaction timeout.
const PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS = 5_000;
// A 500-row save took about 6.3 s against the Production database on 2026-12-08.
const OBSERVED_PRODUCTION_500_ROW_SAVE_MS = 6_356;

describe('SpreadsheetImportService.saveReviewRows transaction', () => {
  function createService() {
    const sourceDocument = {
      id: 'doc-1',
      fileName: 'synthetic.csv',
      type: 'SPREADSHEET',
      status: 'PROCESSED',
      createdAt: new Date('2026-12-08T00:00:00Z'),
    };
    const prisma = { $transaction: jest.fn().mockResolvedValue(sourceDocument) };
    const quotas = { assertImportRows: jest.fn().mockResolvedValue(undefined) };
    const service = new SpreadsheetImportService(
      prisma as unknown as PrismaService,
      {} as ActivityTrackingService,
      quotas as unknown as OrganizationQuotasService,
    );
    return { service, prisma, quotas };
  }

  const dto = {
    sourceType: 'CSV',
    sourceFileName: 'synthetic.csv',
    rows: [
      {
        rowId: 'row-1',
        status: 'READY',
        activityType: 'ELECTRICITY',
        recordDate: '2026-03-31',
        quantity: 1,
        unit: 'kWh',
        issues: [],
      },
    ],
  } as unknown as SaveSpreadsheetReviewRowsDto;

  it('runs the batch in one transaction with an explicit timeout above the Prisma default', async () => {
    const { service, prisma } = createService();

    await service.saveReviewRows('org-1', dto, 'user-1');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      SPREADSHEET_REVIEW_ROWS_TRANSACTION_OPTIONS,
    );
  });

  it('allows several times the observed Production 500-row save time', () => {
    expect(SPREADSHEET_REVIEW_ROWS_TRANSACTION_OPTIONS.timeout).toBeGreaterThan(
      PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS,
    );
    expect(SPREADSHEET_REVIEW_ROWS_TRANSACTION_OPTIONS.timeout).toBeGreaterThanOrEqual(
      4 * OBSERVED_PRODUCTION_500_ROW_SAVE_MS,
    );
  });

  it('checks the row limit before opening the transaction', async () => {
    const { service, prisma, quotas } = createService();
    quotas.assertImportRows.mockRejectedValueOnce(new Error('row limit'));

    await expect(service.saveReviewRows('org-1', dto, 'user-1')).rejects.toThrow('row limit');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
