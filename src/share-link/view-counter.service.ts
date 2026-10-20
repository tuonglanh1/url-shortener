import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createHmac, randomUUID } from 'crypto';
import Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { REDIS } from '../redis/redis.module';
import { ViewerContext } from './share-link.types';

// Same viewer + same link within this window = one view (absorbs refreshes)
const DEDUPE_WINDOW_SEC = 30 * 60;
// HLL keys of links idle this long are dropped from Redis; the PG copy restores them on the next view
const HLL_TTL_SEC = 7 * 24 * 3600;
// Also the maximum delay before owners see new views in PostgreSQL
const FLUSH_INTERVAL_MS = 30_000;
// Shorter than the interval: a lock left by a crashed instance expires before the next tick
const FLUSH_LOCK_TTL_MS = 25_000;
// Links processed per tick for unique viewers; the rest stay in the dirty set for later ticks
const HLL_FLUSH_BATCH = 500;

// Hash linkId → views not yet written to PG. No TTL, so volatile-lru never evicts it.
const PENDING_KEY = 'sl:views:pending';
// The batch currently being written to PG; exists only between RENAMENX and DEL
const FLUSHING_KEY = 'sl:views:flushing';
// Set of link ids whose HLL changed since the last flush
const DIRTY_HLL_KEY = 'sl:uv:dirty';
const FLUSH_LOCK_KEY = 'sl:views:flush-lock';
// Stored inside the flushing hash itself, so the batch and its id can never be separated
const BATCH_ID_FIELD = '__batch_id';

// Do NOT block "Zalo", "FBAN", "FB_IAB": those are in-app browsers used by real people
const BOT_UA_PATTERN =
  /bot|crawler|spider|slurp|facebookexternalhit|headlesschrome|lighthouse|curl|wget|python-requests|go-http-client|okhttp|java\//i;

// KEYS: 1 primary dedupe key, 2 visitorId dedupe key, 3 pending hash, 4 HLL, 5 dirty set
// ARGV: 1 linkId, 2 dedupe window (s), 3 HLL element, 4 '1' to mark the visitorId, 5 HLL TTL (s)
const RECORD_VIEW_LUA = `
local counted = 0
-- Dedupe: only the first view inside the 30-minute window counts; refreshes are ignored
if redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[2]) then
  redis.call('HINCRBY', KEYS[3], ARGV[1], 1)
  counted = 1
end
-- First visit without a cookie: also mark the visitorId just issued so the refresh (now with cookie) is not recounted
if ARGV[4] == '1' then
  redis.call('SET', KEYS[2], '1', 'EX', ARGV[2])
end
-- Cookieless request whose IP+UA was already seen in the window: almost certainly a refresh from someone
-- already counted (cookies blocked). Its visitorId is brand new, so adding it would inflate unique viewers.
if counted == 1 or ARGV[4] ~= '1' then
  if redis.call('PFADD', KEYS[4], ARGV[3]) == 1 then
    redis.call('SADD', KEYS[5], ARGV[1])
  end
  redis.call('EXPIRE', KEYS[4], ARGV[5])
end
return counted
`;

// Delete the lock only if we still own it: if our flush outlived the TTL, another instance may hold it now
const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

@Injectable()
export class ViewCounterService {
  private readonly logger = new Logger(ViewCounterService.name);
  // Rotating this secret resets dedupe/unique tracking, which is acceptable
  private readonly fingerprintSecret = process.env.VIEW_FINGERPRINT_SECRET ?? 'dev-fingerprint-secret';

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    private readonly dataSource: DataSource,
  ) {
    this.redis.defineCommand('recordShareView', { numberOfKeys: 5, lua: RECORD_VIEW_LUA });
  }

  /** Fire-and-forget: returns immediately; failures are only logged. */
  recordView(linkId: string, ownerId: string, viewer: ViewerContext): void {
    // Owner viewing their own submission: not counted (only detectable when logged in)
    if (viewer.userId && viewer.userId === ownerId) return;
    if (!viewer.userAgent || BOT_UA_PATTERN.test(viewer.userAgent)) return;

    // Dedupe on the most stable identity: userId > cookie visitorId > IP+UA (first visit, no cookie yet)
    const visitorKey = this.dedupeKey(linkId, `v:${viewer.visitorId}`);
    const primaryKey = viewer.userId
      ? this.dedupeKey(linkId, `u:${viewer.userId}`)
      : viewer.visitorIdIsNew
        ? this.dedupeKey(linkId, `n:${viewer.ip}|${viewer.userAgent}`)
        : visitorKey;
    const markVisitor = !viewer.userId && viewer.visitorIdIsNew ? '1' : '';
    // HLL element uses the stable identity (never IP+UA), so a later visit with the cookie is the same person
    const uniqueElement = this.hmac(viewer.userId ? `u:${viewer.userId}` : `v:${viewer.visitorId}`);

    this.redis
      .recordShareView(
        primaryKey, visitorKey, PENDING_KEY, `sl:uv:${linkId}`, DIRTY_HLL_KEY,
        linkId, DEDUPE_WINDOW_SEC, uniqueElement, markVisitor, HLL_TTL_SEC,
      )
      .catch((err) => this.logger.warn(`record view failed: ${(err as Error).message}`));
  }

  @Interval(FLUSH_INTERVAL_MS)
  async flush(): Promise<void> {
    // Every instance runs @Interval; the lock makes sure only one of them flushes per tick
    const lockToken = randomUUID();
    try {
      const acquired = await this.redis.set(FLUSH_LOCK_KEY, lockToken, 'PX', FLUSH_LOCK_TTL_MS, 'NX');
      if (!acquired) return;
    } catch (err) {
      this.logger.warn(`view flush skipped, lock unavailable: ${(err as Error).message}`);
      return;
    }
    try {
      await this.flushViewCounts();
      await this.flushUniqueViewers();
    } catch (err) {
      this.logger.error(`view flush failed: ${(err as Error).message}`);
    } finally {
      await this.redis.eval(RELEASE_LOCK_LUA, 1, FLUSH_LOCK_KEY, lockToken).catch(() => undefined);
    }
  }

  private async flushViewCounts(): Promise<void> {
    // If the previous "flushing" batch did not finish (crash, PG error), process it again; never rename over it
    if (!(await this.redis.exists(FLUSHING_KEY))) {
      try {
        // Atomic: views arriving after this point land in a fresh "pending" hash
        await this.redis.renamenx(PENDING_KEY, FLUSHING_KEY);
      } catch (err) {
        if (/no such key/i.test((err as Error).message)) return; // no new views
        throw err;
      }
    }
    // Assign the batch id exactly once → retries reuse it → PG skips a batch it already applied
    await this.redis.hsetnx(FLUSHING_KEY, BATCH_ID_FIELD, randomUUID());
    const { [BATCH_ID_FIELD]: batchId, ...deltasByLink } = await this.redis.hgetall(FLUSHING_KEY);
    // Two parallel arrays feed unnest() below: one UPDATE for the whole batch instead of one per link
    const linkIds = Object.keys(deltasByLink);
    const deltas = linkIds.map((id) => Number(deltasByLink[id]));

    if (linkIds.length > 0) {
      await this.dataSource.transaction(async (manager) => {
        const inserted: unknown[] = await manager.query(
          `INSERT INTO share_link_view_flushes (batch_id) VALUES ($1)
           ON CONFLICT DO NOTHING RETURNING batch_id`,
          [batchId],
        );
        // Batch already committed last time (crash after commit, before DEL) → do not add it twice
        if (inserted.length === 0) return;
        await manager.query(
          `UPDATE share_links l
              SET view_count = l.view_count + d.delta
             FROM unnest($1::varchar[], $2::bigint[]) AS d(id, delta)
            WHERE l.id = d.id`,
          [linkIds, deltas],
        );
      });
    }
    // Only after the PG commit: a crash before this line leaves the batch for the next tick to retry
    await this.redis.del(FLUSHING_KEY);
  }

  private async flushUniqueViewers(): Promise<void> {
    // Losing dirty marks in a crash only delays unique_viewers in PG until the next PFADD
    const linkIds = await this.redis.spop(DIRTY_HLL_KEY, HLL_FLUSH_BATCH);
    if (linkIds.length === 0) return;

    const rows: { id: string; unique_viewers_hll: Buffer | null }[] = await this.dataSource.query(
      `SELECT id, unique_viewers_hll FROM share_links WHERE id = ANY($1)`,
      [linkIds],
    );

    for (const row of rows) {
      const hllKey = `sl:uv:${row.id}`;
      if (row.unique_viewers_hll) {
        // The Redis key may have expired and been recreated from scratch → union it with the PG copy.
        // PFMERGE is a union (idempotent): merging the old copy again never double counts.
        const restoreKey = `${hllKey}:restore`;
        await this.redis
          .multi()
          .set(restoreKey, row.unique_viewers_hll, 'EX', 60)
          .pfmerge(hllKey, restoreKey)
          .del(restoreKey)
          .expire(hllKey, HLL_TTL_SEC)
          .exec();
      }
      // getBuffer, not get: HLL is binary and would be corrupted by UTF-8 decoding
      const [hllBytes, uniqueViewers] = await Promise.all([
        this.redis.getBuffer(hllKey),
        this.redis.pfcount(hllKey),
      ]);
      if (!hllBytes) continue;
      await this.dataSource.query(
        `UPDATE share_links SET unique_viewers = $2, unique_viewers_hll = $3 WHERE id = $1`,
        [row.id, uniqueViewers, hllBytes],
      );
    }
  }

  private dedupeKey(linkId: string, identity: string): string {
    return `sl:seen:${linkId}:${this.hmac(identity)}`;
  }

  // HMAC with a server secret: no raw IP/UA is stored and fingerprints cannot be reversed
  private hmac(value: string): string {
    return createHmac('sha256', this.fingerprintSecret).update(value).digest('base64url').slice(0, 16);
  }
}
