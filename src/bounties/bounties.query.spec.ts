import { ArgumentMetadata, ParseUUIDPipe } from '@nestjs/common';
import { BountiesService } from './bounties.service';
import { AssetType, BountyDifficulty, BountyStatus } from '../common/enums';

describe('BountiesController repositoryId query pipe', () => {
  const repositoryIdMetadata: ArgumentMetadata = {
    type: 'query',
    metatype: String,
    data: 'repositoryId',
  };
  const pipe = new ParseUUIDPipe({ version: '4', optional: true });

  it('accepts undefined when repositoryId is omitted', async () => {
    await expect(
      pipe.transform(undefined, repositoryIdMetadata),
    ).resolves.toBeUndefined();
  });

  it('accepts a valid v4 UUID string', async () => {
    const validUuid = 'c73bcdcc-2669-4bf6-81d3-e4ae73fb11fd';
    await expect(pipe.transform(validUuid, repositoryIdMetadata)).resolves.toBe(
      validUuid,
    );
  });

  it('rejects a non-UUID string with BadRequestException', async () => {
    await expect(
      pipe.transform('not-a-uuid', repositoryIdMetadata),
    ).rejects.toThrow();
  });
});

describe('BountiesController sponsorId query pipe', () => {
  const sponsorIdMetadata: ArgumentMetadata = {
    type: 'query',
    metatype: String,
    data: 'sponsorId',
  };
  const pipe = new ParseUUIDPipe({ version: '4', optional: true });

  it('accepts a valid v4 UUID sponsorId and rejects non-UUID strings', async () => {
    const validUuid = 'c73bcdcc-2669-4bf6-81d3-e4ae73fb11fd';
    await expect(pipe.transform(validUuid, sponsorIdMetadata)).resolves.toBe(
      validUuid,
    );
    await expect(
      pipe.transform('not-a-uuid', sponsorIdMetadata),
    ).rejects.toThrow();
  });
});

describe('BountiesService.list filtering', () => {
  it('applies status, difficulty, asset, repositoryId, sponsorId, and primaryLanguage filters', async () => {
    const andWhereCalls: Array<[string, Record<string, unknown>]> = [];
    const mockQb = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      andWhere: jest.fn((clause: string, params: Record<string, unknown>) => {
        andWhereCalls.push([clause, params]);
        return mockQb;
      }),
      getMany: jest.fn().mockResolvedValue([]),
    };
    const mockBountyRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(mockQb),
    } as any;

    const service = new BountiesService(
      mockBountyRepo,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const repoId = '11111111-1111-4111-8111-111111111111';
    const sponsorId = '22222222-2222-4222-8222-222222222222';

    await service.list({
      status: BountyStatus.FUNDED,
      difficulty: BountyDifficulty.BEGINNER,
      asset: AssetType.USDC,
      repositoryId: repoId,
      sponsorId,
      primaryLanguage: 'TypeScript',
    });

    expect(andWhereCalls).toEqual([
      ['bounty.status = :status', { status: BountyStatus.FUNDED }],
      [
        'bounty.difficulty = :difficulty',
        { difficulty: BountyDifficulty.BEGINNER },
      ],
      ['bounty.asset = :asset', { asset: AssetType.USDC }],
      ['issue.repositoryId = :repositoryId', { repositoryId: repoId }],
      ['bounty.sponsorId = :sponsorId', { sponsorId }],
      [
        'repository.primaryLanguage = :primaryLanguage',
        { primaryLanguage: 'TypeScript' },
      ],
    ]);
  });
});
