export const AI_PROVIDER_OPENAI = 'OPENAI';
export const AI_SCOPE_DOCUMENT_EXTRACTION = 'DOCUMENT_EXTRACTION';

export const AI_UNAVAILABLE_MESSAGE =
  'AI document extraction is not enabled for this organization. Use manual entry or spreadsheet import instead.';

// Legacy AI entitlement: organizations that existed before the AI authorization policy may
// record in-app consent themselves. Synthetic or test documents only; a future real-data
// consent needs a new version and does not inherit this one.
export const LEGACY_AI_CONSENT_VERSION = 'legacy-ai-synthetic-v1';
export const LEGACY_AI_POLICY_VERSION = 'legacy-ai-v1';
export const LEGACY_AI_CUSTOMER_STATUSES: readonly string[] = ['PENDING', 'PILOT'];
export const LEGACY_AI_CONSENT_UNAVAILABLE_MESSAGE =
  'AI document extraction consent is not available for this organization.';
export const LEGACY_AI_CONSENT_MANAGED_MESSAGE =
  'AI document extraction for this organization is managed by a CarbonLite administrator.';

// Applied only when the organization has no quota policy at the moment of consent.
export const LEGACY_AI_DEFAULT_QUOTA = {
  enabled: true,
  periodDays: 30,
  uploadLimit: 20,
  dailyUploadLimit: 5,
  maxFileSizeBytes: 10 * 1024 * 1024,
  maxConcurrentExtractions: 1,
  maxImportRows: 500,
} as const;
