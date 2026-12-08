import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { createE2eApp } from './helpers/e2e-app';
import {
  authHeader,
  cleanupTestData,
  createTestUser,
  uniqueTestId,
} from './helpers/factories';

// Production on 2026-12-08: a valid 500-row "Save all" spent more than Prisma's
// default 5 s interactive-transaction timeout writing rows one by one over the
// network to the database and failed with P2028 (HTTP 500, nothing stored).
// A per-row delay in the disposable test database reproduces that latency.
const PER_ROW_DELAY_SECONDS = 0.015; // 500 rows -> about 7.5 s inside the transaction

const ROW_COUNT = 500;

function reviewRow(index: number, sourceFileName: string) {
  return {
    rowId: `csv-row-${index}`,
    status: 'READY',
    activityType: 'ELECTRICITY',
    rawActivityType: 'Electricity',
    recordDate: '2026-03-31',
    rawRecordDate: '2026-03-31',
    quantity: 18450,
    rawQuantity: '18450',
    unit: 'kWh',
    jurisdictionCountry: 'CA',
    jurisdictionRegion: 'AB',
    facilityName: 'Synthetic facility',
    sourceReference: `Synthetic acceptance row ${index}`,
    sourceFileName,
    sourceSheetName: 'Sheet1',
    sourceRow: index + 2,
    rawSourceRow: {
      activityType: 'ELECTRICITY',
      recordDate: '2026-03-31',
      quantity: '18450',
      unit: 'kWh',
      sourceReference: `Synthetic acceptance row ${index}`,
      notes: 'Synthetic test data',
    },
    notes: 'Synthetic test data',
    issues: [],
    matchingStatus: 'MATCHED',
    reportTreatment: 'INCLUDE',
    calculationStatus: 'CALCULATED',
  };
}

describe('Spreadsheet import: 500 rows with Production-like database latency (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const testRunId = uniqueTestId('spreadsheet-500');

  beforeAll(async () => {
    const e2e = await createE2eApp();
    app = e2e.app;
    prisma = e2e.prisma;
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION e2e_slow_review_row_write() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_sleep(${PER_ROW_DELAY_SECONDS});
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER e2e_slow_review_row_write
      BEFORE INSERT OR UPDATE ON "SpreadsheetImportReviewRow"
      FOR EACH ROW EXECUTE FUNCTION e2e_slow_review_row_write()`);
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'DROP TRIGGER IF EXISTS e2e_slow_review_row_write ON "SpreadsheetImportReviewRow"',
    );
    await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_slow_review_row_write()');
    await cleanupTestData(prisma, testRunId);
    await app.close();
  });

  it(
    'saves all 500 rows and their source document',
    async () => {
      const user = await createTestUser(app, {
        organizationName: `${testRunId} Org`,
        email: `user-${testRunId}@carbonlite-e2e.test`,
      });
      const sourceFileName = `${testRunId}.csv`;
      const payload = {
        sourceType: 'CSV',
        sourceFileName,
        importBatchId: `batch-${testRunId}`,
        rows: Array.from({ length: ROW_COUNT }, (_, index) => reviewRow(index, sourceFileName)),
      };

      const response = await request(app.getHttpServer())
        .post('/api/spreadsheet-import/review-rows')
        .set(authHeader(user.accessToken))
        .send(payload);

      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({
        savedCount: ROW_COUNT,
        readyCount: ROW_COUNT,
        needsReviewCount: 0,
        failedRows: [],
      });
      await expect(
        prisma.spreadsheetImportReviewRow.count({
          where: { organizationId: user.user.organizationId },
        }),
      ).resolves.toBe(ROW_COUNT);
      await expect(
        prisma.document.count({
          where: { organizationId: user.user.organizationId, type: 'SPREADSHEET' },
        }),
      ).resolves.toBe(1);
    },
    60_000,
  );
});
