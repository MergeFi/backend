import { ArgumentMetadata, ParseUUIDPipe } from '@nestjs/common';
import { BountiesService } from './bounties.service';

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


describe('BountiesService.search', () => {
  it('throws BadRequestException on empty search query', async () => {
    const service = new BountiesService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await expect(service.search('   ')).rejects.toThrow(
      'Search query "q" must not be empty',
    );
  });

  it('escapes LIKE wildcards, searches issue & repository fields, and clamps limit', async () => {
    const whereCalls: Array<[string, Record<string, unknown>]> = [];
    const mockQb = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn((clause: string, params: Record<string, unknown>) => {
        whereCalls.push([clause, params]);
        return mockQb;
      }),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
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

    await service.search('100%_usdc', 999);

    expect(whereCalls).toHaveLength(1);
    expect(whereCalls[0][0]).toContain('issue.title ILIKE :pattern');
    expect(whereCalls[0][0]).toContain('repository.fullName ILIKE :pattern');
    expect(whereCalls[0][1]).toEqual({ pattern: '%100\\%\\_usdc%' });
    expect(mockQb.limit).toHaveBeenCalledWith(100);
  });
});
