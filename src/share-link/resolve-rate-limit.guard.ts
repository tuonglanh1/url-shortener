import {
  CallHandler, CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger,
  NestInterceptor, NotFoundException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import Redis from 'ioredis';
import { catchError, Observable, throwError } from 'rxjs';
import { REDIS } from '../redis/redis.module';

const REQUESTS_PER_MINUTE = 120;
const MISS_WINDOW_SEC = 10 * 60;
const MISSES_PER_WINDOW = 30;
const BLOCK_SEC = 60 * 60;

const blockKey = (ip: string) => `rl:resolve:block:${ip}`;
const missKey = (ip: string) => `rl:resolve:miss:${ip}`;

/**
 * Per-IP limits for the public resolve endpoint (design doc §8):
 * a generous request budget (CGNAT puts many students behind one IP) plus a hard block for IPs
 * that keep hitting 404s, which is the clearest signal of id enumeration.
 */
@Injectable()
export class ResolveRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(ResolveRateLimitGuard.name);

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    // req.ip is the client IP only if TRUST_PROXY matches the proxies in front of the app (see main.ts)
    const ip = req.ip ?? 'unknown';
    // Fixed window: one counter per IP per wall-clock minute; the minute number is part of the key
    const windowKey = `rl:resolve:${ip}:${Math.floor(Date.now() / 60_000)}`;

    let results: [Error | null, unknown][] | null;
    try {
      // One round trip: request counter + block status
      results = await this.redis.multi().incr(windowKey).expire(windowKey, 60).ttl(blockKey(ip)).exec();
    } catch (err) {
      // Fail open: a Redis outage must not take the share pages down with it
      this.logger.warn(`rate limit check failed: ${(err as Error).message}`);
      return true;
    }
    if (!results) return true;

    // exec() returns one [error, value] pair per queued command, in order: INCR, EXPIRE, TTL
    const requestCount = Number(results[0][1]);
    // TTL returns -2 when the block key does not exist, so only a positive value means "blocked"
    const blockTtl = Number(results[2][1]);
    if (blockTtl > 0) throw tooManyRequests(res, blockTtl);
    if (requestCount > REQUESTS_PER_MINUTE) throw tooManyRequests(res, 60 - (Math.floor(Date.now() / 1000) % 60));
    return true;
  }
}

/** Counts 404 outcomes per IP and blocks the IP once it looks like it is guessing ids. */
@Injectable()
export class ResolveMissInterceptor implements NestInterceptor {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const ip = context.switchToHttp().getRequest<Request>().ip ?? 'unknown';
    return next.handle().pipe(
      catchError((err: unknown) => {
        // Only 404s count: 403/410 mean the id was real, which a guesser cannot know in advance
        if (err instanceof NotFoundException) void this.recordMiss(ip);
        // Re-throw unchanged so Nest still sends the original 404 to the client
        return throwError(() => err);
      }),
    );
  }

  private async recordMiss(ip: string): Promise<void> {
    try {
      // EXPIRE NX sets the TTL only on the first miss, so the 10-minute window does not slide forward with every miss
      const results = await this.redis.multi().incr(missKey(ip)).expire(missKey(ip), MISS_WINDOW_SEC, 'NX').exec();
      if (Number(results?.[0][1]) > MISSES_PER_WINDOW) {
        await this.redis.set(blockKey(ip), '1', 'EX', BLOCK_SEC);
      }
    } catch {
      // Best effort only
    }
  }
}

function tooManyRequests(res: Response, retryAfterSec: number): HttpException {
  res.setHeader('Retry-After', String(retryAfterSec));
  return new HttpException({ code: 'RATE_LIMITED', message: 'Bạn thao tác quá nhanh, vui lòng thử lại sau' }, HttpStatus.TOO_MANY_REQUESTS);
}
