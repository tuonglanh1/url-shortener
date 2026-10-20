import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';

export const REDIS = Symbol('REDIS');

// Global: any module can inject the shared client with @Inject(REDIS) without importing RedisModule
@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      // Short commandTimeout: a slow Redis falls back to the DB instead of dragging p95 up
      useFactory: () =>
        new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          commandTimeout: 30,
          // Fail fast while disconnected instead of queueing commands; callers fall back to the DB
          maxRetriesPerRequest: 1,
        }),
    },
  ],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    await this.redis.quit();
  }
}
