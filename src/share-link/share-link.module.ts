import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ResolveMissInterceptor, ResolveRateLimitGuard } from './resolve-rate-limit.guard';
import { ShareLinkController } from './share-link.controller';
import { ShareLink } from './share-link.entity';
import { ShareLinkService } from './share-link.service';
import { ViewCounterService } from './view-counter.service';

@Module({
  imports: [TypeOrmModule.forFeature([ShareLink])],
  controllers: [ShareLinkController],
  providers: [ShareLinkService, ViewCounterService, ResolveRateLimitGuard, ResolveMissInterceptor],
  exports: [ShareLinkService],
})
export class ShareLinkModule {}
