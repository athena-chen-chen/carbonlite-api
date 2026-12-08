import { Body, Controller, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.service';
import { PlatformAdminGuard } from '../auth/guards/platform-admin.guard';
import { WorkspaceMutationGuard } from '../auth/guards/workspace-mutation.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AiAuthorizationService } from './ai-authorization.service';
import { AcceptLegacyAiConsentDto } from './dto/accept-legacy-ai-consent.dto';
import { RecordAiAuthorizationDto } from './dto/record-ai-authorization.dto';
import { WithdrawAiAuthorizationDto } from './dto/withdraw-ai-authorization.dto';

@Controller('ai-authorization')
@UseGuards(JwtAuthGuard)
export class OrganizationAiAuthorizationController {
  constructor(private readonly authorizations: AiAuthorizationService) {}

  @Get('status')
  getStatus(@CurrentUser() user: AuthenticatedUser) {
    return this.authorizations.getCustomerStatus(user.organizationId);
  }

  // Applies only to the signed-in user's own organization; no organization id is accepted.
  @Post('legacy-consent')
  @UseGuards(WorkspaceMutationGuard)
  async acceptLegacyConsent(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AcceptLegacyAiConsentDto,
  ) {
    await this.authorizations.acceptLegacyConsent(user, dto);
    return this.authorizations.getCustomerStatus(user.organizationId);
  }
}

@Controller('admin/organizations/:organizationId/ai-authorization')
@UseGuards(JwtAuthGuard, PlatformAdminGuard)
export class AiAuthorizationController {
  constructor(private readonly authorizations: AiAuthorizationService) {}

  @Get()
  get(@Param('organizationId') organizationId: string) {
    return this.authorizations.getForAdmin(organizationId);
  }

  @Put()
  record(
    @CurrentUser() user: AuthenticatedUser,
    @Param('organizationId') organizationId: string,
    @Body() dto: RecordAiAuthorizationDto,
  ) {
    return this.authorizations.recordDecision(organizationId, user.id, dto);
  }

  @Post('withdraw')
  withdraw(
    @CurrentUser() user: AuthenticatedUser,
    @Param('organizationId') organizationId: string,
    @Body() dto: WithdrawAiAuthorizationDto,
  ) {
    return this.authorizations.withdraw(
      organizationId,
      user.id,
      dto.withdrawalReference,
    );
  }
}
