import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Bounty, Milestone, Payment } from '../common/entities';
import { ExportsController } from './exports.controller';
import { ExportsService } from './exports.service';

@Module({
  imports: [TypeOrmModule.forFeature([Payment, Bounty, Milestone])],
  controllers: [ExportsController],
  providers: [ExportsService],
})
export class ExportsModule {}
