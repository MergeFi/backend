import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import configuration, {
  AppConfig,
  databaseSslOptions,
} from './config/configuration';
import { entities } from './common/entities/typeorm-entities';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { GithubModule } from './github/github.module';
import { BountiesModule } from './bounties/bounties.module';
import { EscrowModule } from './escrow/escrow.module';
import { TeamsModule } from './teams/teams.module';
import { MilestonesModule } from './milestones/milestones.module';
import { SponsorsModule } from './sponsors/sponsors.module';
import { MaintenancePoolModule } from './maintenance-pool/maintenance-pool.module';
import { ReputationModule } from './reputation/reputation.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { IdempotencyModule } from './common/idempotency/idempotency.module';
import { AdminModule } from './admin/admin.module';
import { SearchModule } from './search/search.module';
import { ExportsModule } from './exports/exports.module';
import { RealtimeModule } from './realtime/realtime.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
    EventEmitterModule.forRoot(),
    // Named throttlers: @Throttle({ short | medium | long: ... }) only takes
    // effect when a throttler of that name is registered here — with a single
    // unnamed entry those overrides were silently no-ops (#287). The limits
    // below are lenient app-wide defaults; per-route @Throttle tightens them.
    ThrottlerModule.forRoot([
      { name: 'default', ttl: 60_000, limit: 120 },
      { name: 'short', ttl: 1_000, limit: 20 },
      { name: 'medium', ttl: 60_000, limit: 120 },
      { name: 'long', ttl: 3_600_000, limit: 5_000 },
    ]),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService<AppConfig, true>) => {
        const database = configService.get('database', { infer: true });
        const env = configService.get('env', { infer: true });
        return {
          type: 'postgres' as const,
          url: database.url,
          entities,
          synchronize: env === 'development' && database.synchronize,
          logging: database.logging,
          ssl: databaseSslOptions(database.ssl, database.sslCa),
          extra: {
            max: database.poolSize,
            idleTimeoutMillis: database.poolIdleTimeoutMs,
            connectionTimeoutMillis: database.poolConnectionTimeoutMs,
          },
          // Retry the initial connection so a database that is briefly
          // unavailable at boot (common under container orchestration) does
          // not crash the app (#1004).
          retryAttempts: 10,
          retryDelay: 3000,
        };
      },
    }),
    AuthModule,
    UsersModule,
    GithubModule,
    EscrowModule,
    BountiesModule,
    TeamsModule,
    MilestonesModule,
    SponsorsModule,
    MaintenancePoolModule,
    ReputationModule,
    AnalyticsModule,
    IdempotencyModule,
    AdminModule,
    SearchModule,
    ExportsModule,
    RealtimeModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // This executes your rate-limiting security guard
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
