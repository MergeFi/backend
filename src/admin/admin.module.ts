import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Bounty, User } from '../common/entities';
import { BountiesModule } from '../bounties/bounties.module';
import { EscrowModule } from '../escrow/escrow.module';
import { UsersModule } from '../users/users.module';
import { AdminController } from './admin.controller';

@Module({
  imports: [
    // RolesGuard resolves the User repository in this module's context.
    TypeOrmModule.forFeature([Bounty, User]),
    BountiesModule,
    EscrowModule,
    UsersModule,
  ],
  controllers: [AdminController],
})
export class AdminModule {}
