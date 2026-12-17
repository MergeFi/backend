import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsNotEmpty,
  IsString,
  MaxLength,
} from 'class-validator';
import {
  USERS_DEFAULT_PAGE_SIZE,
  USERS_MAX_PAGE_SIZE,
  UsersService,
} from './users.service';
import { UserRole } from '../common/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { IsStellarAddress } from '../common/validators/stellar-address.validator';
import { ApiInternalErrorResponse } from '../common/swagger/api-common-responses.decorator';

// Checksum-validated (StrKey), like every other Stellar-address-accepting DTO.
// This value later becomes the on-chain recipient of escrow releases, so a
// malformed address must be rejected here rather than at the Soroban call (#292).
export class StellarAddressChallengeDto {
  @ApiProperty({ description: 'Stellar public address to prove ownership of' })
  @IsStellarAddress()
  stellarAddress: string;
}

// #791: linking requires a signed proof. `nonce`, `message` and `signature`
// come from POST :id/stellar-address/challenge and the wallet's signMessage.
export class SetStellarAddressDto {
  @ApiProperty({ description: 'Stellar public address of the user' })
  @IsStellarAddress()
  stellarAddress: string;

  @ApiProperty({ description: 'Nonce returned by the challenge endpoint' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  nonce: string;

  @ApiProperty({ description: 'Exact challenge message that was signed' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  message: string;

  @ApiProperty({ description: 'Base64 Ed25519 signature over the message' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  signature: string;
}

export class UpdateUserRolesDto {
  @ApiProperty({ enum: UserRole, isArray: true, description: 'Assigned user roles' })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsEnum(UserRole, { each: true })
  roles: UserRole[];
}

@ApiTags('users')
@Controller('users')
@ApiInternalErrorResponse()
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiQuery({ name: 'page', required: false, description: '1-based page number (default 1)' })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `Page size (default ${USERS_DEFAULT_PAGE_SIZE}, max ${USERS_MAX_PAGE_SIZE})`,
  })
  @ApiQuery({ name: 'role', required: false, enum: UserRole })
  @ApiQuery({ name: 'search', required: false, description: 'Filter by username or displayName' })
  @Get()
  list(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('role') role?: UserRole,
    @Query('search') search?: string,
  ) {
    const parsedPage = page ? Number.parseInt(page, 10) : undefined;
    const parsedLimit = limit ? Number.parseInt(limit, 10) : undefined;
    const validRole = role && Object.values(UserRole).includes(role) ? role : undefined;
    return this.usersService.list({
      page: Number.isFinite(parsedPage) ? parsedPage : undefined,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
      role: validRole,
      search,
    });
  }

  @ApiBearerAuth()
  @ApiOperation({ summary: 'Assign roles to a user (#959)' })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MAINTAINER)
  @Patch(':id/roles')
  updateRoles(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateUserRolesDto,
  ) {
    return this.usersService.updateRoles(id, dto.roles);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get(':id')
  findOne(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.usersService.findById(id);
  }

  // #791: issues the nonce-bearing message the wallet signs before PATCH.
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post(':id/stellar-address/challenge')
  issueStellarAddressChallenge(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: StellarAddressChallengeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (user && user.userId !== id) {
      throw new ForbiddenException(
        'You may only update your own Stellar address',
      );
    }
    return this.usersService.issueStellarAddressChallenge(
      id,
      dto.stellarAddress,
    );
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch(':id/stellar-address')
  setStellarAddress(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SetStellarAddressDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (user && user.userId !== id) {
      throw new ForbiddenException(
        'You may only update your own Stellar address',
      );
    }
    return this.usersService.setStellarAddress(id, {
      stellarAddress: dto.stellarAddress,
      nonce: dto.nonce,
      message: dto.message,
      signature: dto.signature,
    });
  }

  // #714: disconnect() was sending PATCH { stellarAddress: null } which the
  // @IsStellarAddress() validator on SetStellarAddressDto always rejects with
  // 400. A dedicated DELETE route accepts no body and sets the column to null,
  // keeping the PATCH route strictly typed for real addresses.
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Delete(':id/stellar-address')
  @HttpCode(HttpStatus.OK)
  clearStellarAddress(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (user && user.userId !== id) {
      throw new ForbiddenException(
        'You may only update your own Stellar address',
      );
    }
    return this.usersService.clearStellarAddress(id);
  }

  // #995: soft-deletes the caller's own account. Tokens are revoked and the JWT strategy
  // refuses the account from then on. No data is erased here.
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Deactivate your own account (#995)' })
  @UseGuards(JwtAuthGuard)
  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  deactivate(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (user && user.userId !== id) {
      throw new ForbiddenException('You may only deactivate your own account');
    }
    return this.usersService.deactivate(id);
  }
}
