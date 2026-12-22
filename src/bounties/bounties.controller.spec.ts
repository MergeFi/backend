import type { Request } from 'express';
import { ArgumentMetadata, ParseUUIDPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BountiesController } from './bounties.controller';
import { BountiesService } from './bounties.service';
import { CreateBountyDto } from './dto/create-bounty.dto';
import { AssetType, BountyDifficulty, BountyStatus } from '../common/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { IdempotencyKey } from '../common/entities/idempotency-key.entity';

describe('BountiesController', () => {
  let controller: BountiesController;
  let bountiesService: {
    create: jest.Mock;
    findOne: jest.Mock;
    fund: jest.Mock;
    claim: jest.Mock;
    approve: jest.Mock;
    reject: jest.Mock;
    refund: jest.Mock;
    list: jest.Mock;
  };

  beforeEach(async () => {
    bountiesService = {
      create: jest
        .fn()
        .mockResolvedValue({ id: 'b1', status: BountyStatus.OPEN }),
      findOne: jest
        .fn()
        .mockResolvedValue({ id: 'b1', status: BountyStatus.OPEN }),
      fund: jest
        .fn()
        .mockResolvedValue({ id: 'b1', status: BountyStatus.FUNDED }),
      claim: jest
        .fn()
        .mockResolvedValue({ id: 'b1', status: BountyStatus.CLAIMED }),
      approve: jest.fn().mockResolvedValue({ id: 'b1', status: 'approved' }),
      reject: jest.fn().mockResolvedValue({ id: 'b1', status: 'rejected' }),
      refund: jest
        .fn()
        .mockResolvedValue({ id: 'b1', status: BountyStatus.REFUNDED }),
      list: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [BountiesController],
      providers: [
        { provide: BountiesService, useValue: bountiesService },
        IdempotencyInterceptor,
        {
          provide: getRepositoryToken(IdempotencyKey),
          useValue: { findOne: jest.fn(), save: jest.fn() },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(BountiesController);
  });

  describe('create', () => {
    it('calls bountiesService.create with the provided DTO', async () => {
      const dto = {
        issueId: '00000000-0000-0000-0000-000000000001',
        sponsorId: '00000000-0000-0000-0000-000000000002',
        amount: '100',
        asset: AssetType.USDC,
        difficulty: BountyDifficulty.INTERMEDIATE,
      };

      await controller.create(dto, { user: { userId: 'u1' } } as any);

      expect(bountiesService.create).toHaveBeenCalledWith(dto, 'u1');
    });
  });

  describe('findOne', () => {
    it('calls bountiesService.findOne with the route param', async () => {
      await controller.findOne('b1');

      expect(bountiesService.findOne).toHaveBeenCalledWith('b1');
    });
  });

  describe('fund', () => {
    it('calls bountiesService.fund with id and funderAddress', async () => {
      await controller.fund(
        'b1',
        { funderAddress: 'GFUNDER' },
        { user: { userId: 'u1' } } as any,
      );

      expect(bountiesService.fund).toHaveBeenCalledWith('b1', 'GFUNDER', 'u1');
    });
  });

  describe('claim', () => {
    it('calls bountiesService.claim with id and the authenticated user id', async () => {
      await controller.claim('b1', {
        user: { userId: 'contributor-1' },
      } as unknown as Request);

      expect(bountiesService.claim).toHaveBeenCalledWith('b1', 'contributor-1');
    });
  });

  describe('approve', () => {
    it('calls bountiesService.approve with the route param', async () => {
      await controller.approve('b1');

      expect(bountiesService.approve).toHaveBeenCalledWith('b1');
    });

    it('is documented in Swagger as deprecated and not implemented (#613)', () => {
      const handler = (
        BountiesController.prototype as unknown as Record<
          string,
          (...args: unknown[]) => unknown
        >
      )['approve'];
      const apiOperation = Reflect.getMetadata('swagger/apiOperation', handler);
      expect(apiOperation).toMatchObject({
        deprecated: true,
        description: 'Not implemented',
      });
    });
  });

  describe('reject', () => {
    it('calls bountiesService.reject with the route param', async () => {
      await controller.reject('b1');

      expect(bountiesService.reject).toHaveBeenCalledWith('b1');
    });

    it('is documented in Swagger as deprecated and not implemented (#613)', () => {
      const handler = (
        BountiesController.prototype as unknown as Record<
          string,
          (...args: unknown[]) => unknown
        >
      )['reject'];
      const apiOperation = Reflect.getMetadata('swagger/apiOperation', handler);
      expect(apiOperation).toMatchObject({
        deprecated: true,
        description: 'Not implemented',
      });
    });
  });

  describe('refund', () => {
    it('calls bountiesService.refund with the route param', async () => {
      await controller.refund('b1', { user: { userId: 'u1' } } as any);

      expect(bountiesService.refund).toHaveBeenCalledWith('b1', 'u1');
    });
  });

  describe('list', () => {
    it('calls bountiesService.list with query params', async () => {
      await controller.list(
        BountyStatus.OPEN,
        BountyDifficulty.BEGINNER,
        AssetType.USDC,
        'repo-1',
        'TypeScript',
      );

      expect(bountiesService.list).toHaveBeenCalledWith({
        status: BountyStatus.OPEN,
        difficulty: BountyDifficulty.BEGINNER,
        asset: AssetType.USDC,
        repositoryId: 'repo-1',
        primaryLanguage: 'TypeScript',
      });
    });
  });

  describe('repositoryId query pipe behavior', () => {
    const repositoryIdMetadata: ArgumentMetadata = {
      type: 'query',
      metatype: String,
      data: 'repositoryId',
    };
    const pipe = new ParseUUIDPipe({ version: '4', optional: true });

    it('accepts undefined when the query param is absent', async () => {
      await expect(
        pipe.transform(undefined, repositoryIdMetadata),
      ).resolves.toBeUndefined();
    });

    it('accepts a valid v4 UUID', async () => {
      const validUuid = 'c73bcdcc-2669-4bf6-81d3-e4ae73fb11fd';
      await expect(
        pipe.transform(validUuid, repositoryIdMetadata),
      ).resolves.toBe(validUuid);
    });

    it('rejects a non-UUID string with BadRequestException', async () => {
      await expect(
        pipe.transform('not-a-uuid', repositoryIdMetadata),
      ).rejects.toThrow();
    });
  });

  describe('CreateBountyDto validation', () => {
    it('rejects a body with no issueId', async () => {
      const dto = plainToInstance(CreateBountyDto, {
        sponsorId: '00000000-0000-0000-0000-000000000001',
        amount: '100',
        asset: AssetType.USDC,
        difficulty: BountyDifficulty.INTERMEDIATE,
      });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });

    it('rejects a body with no sponsorId', async () => {
      const dto = plainToInstance(CreateBountyDto, {
        issueId: '00000000-0000-0000-0000-000000000001',
        amount: '100',
        asset: AssetType.USDC,
        difficulty: BountyDifficulty.INTERMEDIATE,
      });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });

    it('rejects a body with no amount', async () => {
      const dto = plainToInstance(CreateBountyDto, {
        issueId: '00000000-0000-0000-0000-000000000001',
        sponsorId: '00000000-0000-0000-0000-000000000002',
        asset: AssetType.USDC,
        difficulty: BountyDifficulty.INTERMEDIATE,
      });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });
  });

  describe('create throttling (#954)', () => {
    it('configures short-window rate limiting on create()', () => {
      const limit = Reflect.getMetadata(
        'THROTTLER:LIMITshort',
        BountiesController.prototype.create,
      );
      const ttl = Reflect.getMetadata(
        'THROTTLER:TTLshort',
        BountiesController.prototype.create,
      );
      expect(limit).toBe(1);
      expect(ttl).toBe(1000);
    });
  });
});
