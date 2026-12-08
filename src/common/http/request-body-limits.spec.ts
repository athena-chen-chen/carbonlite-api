import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  INestApplication,
  Post,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { WorkspaceMutationGuard } from '../../auth/guards/workspace-mutation.guard';
import { OrganizationQuotasService } from '../../organization-quotas/organization-quotas.service';
import { PrismaService } from '../../prisma/prisma.service';
import { SpreadsheetImportController } from '../../spreadsheet-import/spreadsheet-import.controller';
import { SpreadsheetImportService } from '../../spreadsheet-import/spreadsheet-import.service';
import { GlobalExceptionFilter } from '../filters/global-exception.filter';
import { configureRequestBodyLimits } from './request-body-limits';

// The Production 500-row "Save all" request on 2026-12-08 was 827,214 bytes.
const PRODUCTION_500_ROW_PAYLOAD_BYTES = 827_214;

class AllowAsCustomer implements CanActivate {
  canActivate(context: ExecutionContext) {
    context.switchToHttp().getRequest().user = {
      id: 'user-1',
      organizationId: 'org-1',
      role: 'USER',
      accountType: 'CUSTOMER',
    };
    return true;
  }
}

@Controller('other')
class OtherJsonController {
  @Post()
  echo(@Body() body: Record<string, unknown>) {
    return { keys: Object.keys(body ?? {}).length };
  }
}

function reviewRow(index: number) {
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
    sourceFileName: 'synthetic-import.csv',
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
    notes: 'Synthetic test data '.repeat(20),
    issues: [],
    matchingStatus: 'MATCHED',
    reportTreatment: 'INCLUDED',
    scope: 'SCOPE_2',
    calculationStatus: 'CALCULATED',
    calculationMessage: 'Calculated with the matched factor.',
    matchedFactorId: 'factor-ab-electricity-2026',
    matchedFactorName: 'Alberta electricity grid average',
    matchedFactorSourceYear: 2026,
    matchedFactorValue: 0.438,
    matchedFactorUnit: 'kg CO2e/kWh',
    matchedFactorVersion: 'v1',
    matchedFactorSourceAuthority: 'Synthetic authority',
    matchedFactorSourceDocument: 'Synthetic factor document',
    matchedFactorVerificationStatus: 'VERIFIED',
    matchedFactorConfidenceLevel: 'HIGH',
    matchedFactorAssumptions: 'Synthetic assumption text for size. '.repeat(10),
    factorSelectionReason: 'EXACT_MATCH',
    factorSelectionExplanation: 'Synthetic explanation text for size. '.repeat(10),
    calculatedEmissionsKgCO2e: 8081.1,
  };
}

function reviewRowsBody(rowCount: number) {
  return {
    sourceType: 'CSV',
    importBatchId: 'synthetic-batch',
    sourceFileName: 'synthetic-import.csv',
    rows: Array.from({ length: rowCount }, (_, index) => reviewRow(index)),
  };
}

describe('request body limits', () => {
  let app: INestApplication;
  const assertImportRows = jest.fn();
  const saveReviewRows = jest.fn();

  async function createApp(withRouteLimit: boolean) {
    const quotas = new OrganizationQuotasService({
      organizationQuota: {
        findUnique: jest.fn().mockResolvedValue({
          enabled: true,
          maxImportRows: 500,
          organization: {
            isActive: true,
            customerStatus: 'PENDING',
            legacyAiEntitlement: { revokedAt: null },
          },
        }),
      },
    } as unknown as PrismaService);
    assertImportRows.mockImplementation((organizationId: string, rows: number) =>
      quotas.assertImportRows(organizationId, rows),
    );
    // Same first step as SpreadsheetImportService.saveReviewRows: the row quota.
    saveReviewRows.mockImplementation(async (organizationId: string, dto: { rows: unknown[] }) => {
      await assertImportRows(organizationId, dto.rows.length);
      return { saved: dto.rows.length };
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [SpreadsheetImportController, OtherJsonController],
      providers: [{ provide: SpreadsheetImportService, useValue: { saveReviewRows } }],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(AllowAsCustomer)
      .overrideGuard(WorkspaceMutationGuard)
      .useClass(AllowAsCustomer)
      .compile();

    app = moduleRef.createNestApplication();
    if (withRouteLimit) configureRequestBodyLimits(app);
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  }

  afterEach(async () => {
    await app?.close();
    jest.clearAllMocks();
  });

  it('builds a 500-row request at least as large as the Production one', () => {
    expect(Buffer.byteLength(JSON.stringify(reviewRowsBody(500)))).toBeGreaterThanOrEqual(
      PRODUCTION_500_ROW_PAYLOAD_BYTES,
    );
  });

  describe('with the route-scoped limit (as in main.ts)', () => {
    beforeEach(() => createApp(true));

    it('accepts a valid 500-row spreadsheet import', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/spreadsheet-import/review-rows')
        .send(reviewRowsBody(500));

      expect(response.status).toBe(201);
      expect(response.body).toEqual({ saved: 500 });
      expect(assertImportRows).toHaveBeenCalledWith('org-1', 500);
    });

    it('still refuses 501 rows with the row quota error, not a size error', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/spreadsheet-import/review-rows')
        .send(reviewRowsBody(501));

      expect(response.status).toBe(429);
      expect(response.body).toMatchObject({
        code: 'IMPORT_ROW_QUOTA_EXCEEDED',
        limit: 500,
      });
      expect(assertImportRows).toHaveBeenCalledWith('org-1', 501);
    });

    it('rejects an oversized spreadsheet request with 413 before the handler runs', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/spreadsheet-import/review-rows')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ sourceType: 'CSV', rows: [{ notes: 'x'.repeat(2 * 1024 * 1024) }] }));

      expect(response.status).toBe(413);
      expect(response.body).toMatchObject({ statusCode: 413, message: 'Request body is too large.' });
      expect(saveReviewRows).not.toHaveBeenCalled();
    });

    it('keeps the default 100 kB limit on other routes', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/other')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ padding: 'x'.repeat(150 * 1024) }));

      expect(response.status).toBe(413);
      expect(response.body).toMatchObject({ statusCode: 413, message: 'Request body is too large.' });
    });

    it('still parses ordinary JSON on other routes (global parser stays registered)', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/other')
        .send({ a: 1, b: 2 });

      expect(response.status).toBe(201);
      expect(response.body).toEqual({ keys: 2 });
    });
  });

  describe('without the route-scoped limit (Production before the fix)', () => {
    beforeEach(() => createApp(false));

    it('rejects the valid 500-row import at the default body limit', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/spreadsheet-import/review-rows')
        .send(reviewRowsBody(500));

      expect(response.status).toBe(413);
      expect(saveReviewRows).not.toHaveBeenCalled();
    });
  });
});
