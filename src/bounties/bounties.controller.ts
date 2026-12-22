import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler'; // Import the Throttle decorator
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { BountiesService } from './bounties.service';
import { CreateBountyDto } from './dto/create-bounty.dto';
import { ClaimBountyDto } from './dto/claim-bounty.dto';
import { AssetType, BountyDifficulty, BountyStatus } from '../common/enums';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { IsStellarAddress } from '../common/validators/stellar-address.validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../common/enums';
import { Request } from 'express';
import {
  ApiInternalErrorResponse,
  ApiStandardErrorResponses,
} from '../common/swagger/api-common-responses.decorator';

export class DisputeBountyDto {
  @ApiProperty({ description: 'Why the bounty is being disputed', maxLength: 2000 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;
}

export class FundBountyDto {
  @ApiProperty({ description: 'Stellar public key of the funder' })
  @IsStellarAddress()
  funderAddress: string;
}

@ApiTags('bounties')
@Controller('bounties')
@ApiInternalErrorResponse()
export class BountiesController {
  constructor(private readonly bountiesService: BountiesService) {}

  @ApiOperation({
    summary: 'Create a bounty',
    description: 'Rate-limited to 1 request/second.',
  })
  @ApiBearerAuth()
  @ApiStandardErrorResponses()
  @Throttle({ short: { limit: 1, ttl: 1000 } })
  @Idempotent('bounty.create')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.SPONSOR, UserRole.MAINTAINER)
  @Post()
  create(@Body() dto: CreateBountyDto, @Req() req: Request) {
    const userId = (req.user as any).userId;
    return this.bountiesService.create(dto, userId);
  }

  @ApiOperation({
    summary: 'List bounties',
    description:
      'Public endpoint, rate-limited to 1000 requests/hour. Filters: status, difficulty, asset, repositoryId, primaryLanguage, sponsorId.',
  })
  // Public list: Lenient but protected against resource exhaustion (max 1000/hr)
  @Throttle({ long: { limit: 1000, ttl: 3600000 } })
  @Get()
  list(
    @Query('status', new ParseEnumPipe(BountyStatus, { optional: true }))
    status?: BountyStatus,
    @Query(
      'difficulty',
      new ParseEnumPipe(BountyDifficulty, { optional: true }),
    )
    difficulty?: BountyDifficulty,
    @Query('asset', new ParseEnumPipe(AssetType, { optional: true }))
    asset?: AssetType,
    @Query('repositoryId', new ParseUUIDPipe({ version: '4', optional: true }))
    repositoryId?: string,
    @Query('primaryLanguage') primaryLanguage?: string,
    @Query('sponsorId') sponsorId?: string,
  ) {
    return this.bountiesService.list({
      status,
      difficulty,
      asset,
      repositoryId,
      primaryLanguage,
      sponsorId,
    });
  }

  @ApiOperation({
    summary: 'Search bounties across issue titles and repository names',
    description: 'Public endpoint, rate-limited to 1000 requests/hour.',
  })
  @Throttle({ long: { limit: 1000, ttl: 3600000 } })
  @Get('search')
  search(@Query('q') q?: string, @Query('limit') limitRaw?: string) {
    const trimmed = typeof q === 'string' ? q.trim() : '';
    if (!trimmed) {
      throw new BadRequestException('Search query "q" must not be empty');
    }
    const parsed = limitRaw !== undefined ? Number(limitRaw) : 25;
    const limit =
      Number.isFinite(parsed) && parsed >= 1
        ? Math.min(Math.floor(parsed), 100)
        : 25;
    return this.bountiesService.search(trimmed, limit);
  }

  @ApiOperation({ summary: 'Get a bounty by id' })
  @ApiStandardErrorResponses()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Get(':id')
  findOne(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.bountiesService.findOne(id);
  }

  @ApiOperation({
    summary: 'Fund a bounty',
    description: 'Rate-limited to 1 request/second.',
  })
  @ApiBearerAuth()
  @ApiStandardErrorResponses()
  // High-value mutation: Strict rate limiting (max 1 req/sec)
  @Throttle({ short: { limit: 1, ttl: 1000 } })
  @Idempotent('bounty.fund')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.SPONSOR, UserRole.MAINTAINER)
  @Post(':id/fund')
  fund(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: FundBountyDto,
    @Req() req: Request,
  ) {
    const userId = (req.user as any).userId;
    return this.bountiesService.fund(id, dto.funderAddress, userId);
  }

  @ApiOperation({
    summary: 'Claim a bounty',
    description: 'Rate-limited to 1 request/second.',
  })
  @ApiBearerAuth()
  @ApiStandardErrorResponses()
  // High-value mutation: Strict rate limiting (max 1 req/sec)
  @Throttle({ short: { limit: 1, ttl: 1000 } })
  @Idempotent('bounty.claim')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.CONTRIBUTOR)
  @Post(':id/claim')
  claim(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: Request) {
    const userId = (req.user as any).userId;
    return this.bountiesService.claim(id, userId);
  }

  @ApiOperation({ summary: 'Approve a claimed bounty' })
  @ApiBearerAuth()
  @ApiStandardErrorResponses()
  @Idempotent('bounty.approve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MAINTAINER)
  @Post(':id/approve')
  approve(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.bountiesService.approve(id);
  }

  @ApiOperation({ summary: 'Reject a claimed bounty' })
  @ApiBearerAuth()
  @ApiStandardErrorResponses()
  @Idempotent('bounty.reject')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MAINTAINER)
  @Post(':id/reject')
  reject(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.bountiesService.reject(id);
  }

  @ApiOperation({
    summary: 'Refund a bounty to its funder',
    description:
      "Allowed for the bounty's sponsor or the maintainer of the bounty's repository; " +
      'funds always return to the original funder. Rate-limited to 1 request/second.',
  })
  @ApiBearerAuth()
  @ApiStandardErrorResponses()
  // High-value mutation: Strict rate limiting (max 1 req/sec)
  @Throttle({ short: { limit: 1, ttl: 1000 } })
  @Idempotent('bounty.refund')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.SPONSOR, UserRole.MAINTAINER)
  @Post(':id/refund')
  refund(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: Request) {
    const userId = (req.user as any).userId;
    return this.bountiesService.refund(id, userId);
  }


  @ApiOperation({
    summary: 'Open a dispute on a claimed or in-review bounty',
    description:
      'Allowed for the sponsor or the claimant. The bounty moves to "disputed" until an admin resolves it.',
  })
  @ApiBearerAuth()
  @ApiStandardErrorResponses()
  @UseGuards(JwtAuthGuard)
  @Post(':id/dispute')
  dispute(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: DisputeBountyDto,
    @Req() req: Request,
  ) {
    const userId = (req.user as any).userId;
    return this.bountiesService.openDispute(id, userId, dto.reason);
  }

  @ApiOperation({
    summary: 'Delete a bounty',
    description:
      'Soft delete only — preserves state-transition and payment history for ' +
      "audit purposes. Allowed for the bounty's sponsor or the repository's " +
      'maintainer; refused while the bounty has escrowed (locked) funds.',
  })
  @ApiBearerAuth()
  @ApiStandardErrorResponses()
  @Idempotent('bounty.delete')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.SPONSOR, UserRole.MAINTAINER)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: Request) {
    const userId = (req.user as any).userId;
    return this.bountiesService.remove(id, userId);
  }
}
