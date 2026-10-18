import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module';
import { dataSourceOptions } from './database/data-source';
import { RedisModule } from './redis/redis.module';
import { ShareLinkModule } from './share-link/share-link.module';

@Module({
  imports: [
    TypeOrmModule.forRoot(dataSourceOptions),
    ScheduleModule.forRoot(),
    RedisModule,
    AuthModule,
    ShareLinkModule,
  ],
})
export class AppModule {}
