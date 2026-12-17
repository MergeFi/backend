import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { SearchService, SEARCH_MAX_LIMIT } from './search.service';

@ApiTags('search')
@Controller('search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @ApiOperation({
    summary: 'Search bounties, issues and repositories by title or name (#1010)',
  })
  @ApiQuery({ name: 'q', required: true, description: '2 to 100 characters' })
  @ApiQuery({ name: 'limit', required: false, description: `1 to ${SEARCH_MAX_LIMIT}, default 10` })
  @Get()
  search(@Query('q') q?: string, @Query('limit') limit?: string) {
    const query = (q ?? '').trim();
    if (query.length < 2 || query.length > 100) {
      throw new BadRequestException('q must be between 2 and 100 characters');
    }
    const parsed = limit === undefined ? 10 : Number(limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > SEARCH_MAX_LIMIT) {
      throw new BadRequestException(`limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}`);
    }
    return this.searchService.search(query, parsed);
  }
}
