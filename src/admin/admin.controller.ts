import {
  ArrayUnique,
  IsArray,
  IsEnum,
  IsIn,
} from 'class-validator';
import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Repository } from 'typeorm';
import { Bounty } from '../common/entities';
import { UserRole } from '../common/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { BountiesService } from '../bounties/bounties.service';
import { EscrowReconciliationService } from '../escrow/escrow-reconciliation.service';
import { UsersService } from '../users/users.service';

export class UpdateUserRolesAdminDto {
  @ApiProperty({ enum: UserRole, isArray: true })
  @IsArray()
  @ArrayUnique()
  @IsEnum(UserRole, { each: true })
  roles: UserRole[];
}

export class ResolveDisputeDto {
  @ApiProperty({ enum: ['contributor', 'sponsor'] })
  @IsIn(['contributor', 'sponsor'])
  outcome: 'contributor' | 'sponsor';
}

/** Platform administration (#1013). Every route requires the admin role. */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
@Controller('admin')
export class AdminController {
  private readonly startedAt = Date.now();

  constructor(
    @InjectRepository(Bounty) private readonly bountyRepo: Repository<Bounty>,
    private readonly usersService: UsersService,
    private readonly bountiesService: BountiesService,
    private readonly reconciliation: EscrowReconciliationService,
  ) {}

  @ApiOperation({ summary: 'System health and bounty counts by status' })
  @Get('health')
  async health() {
    const rows = await this.bountyRepo
      .createQueryBuilder('bounty')
      .select('bounty.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .groupBy('bounty.status')
      .getRawMany<{ status: string; count: string }>();
    return {
      status: 'ok',
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      bountiesByStatus: Object.fromEntries(rows.map((r) => [r.status, Number(r.count)])),
      checkedAt: new Date().toISOString(),
    };
  }

  @ApiOperation({ summary: 'Replace a user’s roles (may grant admin)' })
  @Post('users/:id/roles')
  updateUserRoles(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateUserRolesAdminDto,
  ) {
    return this.usersService.updateRoles(id, dto.roles, { allowAdmin: true });
  }

  @ApiOperation({ summary: 'Resolve a disputed bounty (#1014)' })
  @Post('bounties/:id/dispute-resolution')
  resolveDispute(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ResolveDisputeDto,
  ) {
    return this.bountiesService.resolveDispute(id, dto.outcome);
  }

  @ApiOperation({ summary: 'Run escrow reconciliation now' })
  @Post('escrow/reconcile')
  reconcileEscrows() {
    return this.reconciliation.reconcileAll();
  }
}
