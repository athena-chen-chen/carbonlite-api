import { Equals, IsBoolean, IsIn, IsString } from 'class-validator';
import { LEGACY_AI_CONSENT_VERSION } from '../ai-authorization.constants';

export class AcceptLegacyAiConsentDto {
  @IsString()
  @IsIn([LEGACY_AI_CONSENT_VERSION])
  consentVersion!: string;

  @IsBoolean()
  @Equals(true)
  acknowledged!: boolean;
}
