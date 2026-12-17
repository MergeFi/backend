import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Bounty, Issue, Repository } from '../common/entities';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';

@Module({
  imports: [TypeOrmModule.forFeature([Bounty, Issue, Repository])],
  controllers: [SearchController],
  providers: [SearchService],
})
export class SearchModule {}
