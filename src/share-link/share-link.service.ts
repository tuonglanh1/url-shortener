import {
  ConflictException, ForbiddenException, GoneException, Inject, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import Redis from 'ioredis';
import { DataSource, Not, QueryFailedError, Repository } from 'typeorm';
import { REDIS } from '../redis/redis.module';
import { RESOLVE_QUERY, ResolveRow, toResolveEntry } from './resolve-entry';
import { ShareLink, ShareLinkStatus } from './share-link.entity';
import { CachedResolveEntry, PublicSubmission, ResolveOutcome, ViewerContext } from './share-link.types';
import { generateShortId, SHORT_ID_PATTERN } from './short-id';
import { ViewCounterService } from './view-counter.service';

// Bump "v1" if the cached JSON shape changes, so old entries are ignored instead of misparsed
const CACHE_PREFIX = 'sl:v1:';
// Revocation does not depend on TTLs (every state change writes through). TTLs only bound staleness
// when a refresh fails: `active` is the worst-case revocation delay; terminal states can live longer.
const CACHE_TTL_MS: Record<ResolveOutcome, number> = {
  active: 60_000,
  disabled: 300_000,
  unavailable: 60_000,
  gone: 3_600_000,
  not_found: 30_000,
};
const MAX_ID_ATTEMPTS = 3;
const MAX_REFRESH_ATTEMPTS = 3;

// Write only when the key is absent or the new version is higher than the cached one.
// Race guard: a reader that read the DB before a writer committed carries an older version
// and therefore cannot overwrite the tombstone the writer just stored.
// Runs atomically inside Redis, so no other client can write between the GET and the SET.
// Value format "<version>|<json>" lets Lua read the version with a regex instead of decoding the JSON.
const SET_IF_NEWER_LUA = `
local current = redis.call('GET', KEYS[1])
if current then
  local currentVersion = tonumber(string.match(current, '^(%d+)|'))
  if currentVersion and currentVersion >= tonumber(ARGV[1]) then
    return 0
  end
end
redis.call('SET', KEYS[1], ARGV[1] .. '|' .. ARGV[2], 'PX', ARGV[3])
return 1
`;

@Injectable()
export class ShareLinkService {
  private readonly logger = new Logger(ShareLinkService.name);
  // Single-flight: concurrent cache misses for the same id in one process share one DB query
  private readonly inflightLoads = new Map<string, Promise<CachedResolveEntry>>();

  constructor(
    @InjectRepository(ShareLink) private readonly links: Repository<ShareLink>,
    private readonly dataSource: DataSource,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly viewCounter: ViewCounterService,
  ) {
    this.redis.defineCommand('setIfNewer', { numberOfKeys: 1, lua: SET_IF_NEWER_LUA });
  }

  // ---------- Public resolve ----------

  async resolve(id: string, viewer: ViewerContext): Promise<{ id: string; submission: PublicSubmission }> {
    // Reject malformed ids early: no Redis/DB work and no junk negative-cache entries
    if (!SHORT_ID_PATTERN.test(id)) throw shareLinkNotFound();

    const entry = (await this.readCache(id)) ?? (await this.loadOnce(id));

    switch (entry.outcome) {
      case 'active':
        // Not awaited: view counting must never slow down or fail the read
        this.viewCounter.recordView(id, entry.ownerId!, viewer);
        return { id, submission: entry.submission! };
      case 'disabled':
        throw new ForbiddenException({ code: 'SHARE_LINK_DISABLED', message: 'Chủ bài đã tạm tắt chia sẻ' });
      case 'unavailable':
        throw new ForbiddenException({ code: 'SHARE_LINK_UNAVAILABLE', message: 'Bài làm hiện không khả dụng' });
      case 'gone':
        throw new GoneException({ code: 'SHARE_LINK_GONE', message: 'Link chia sẻ đã bị gỡ' });
      default:
        throw shareLinkNotFound();
    }
  }

  // ---------- Owner actions ----------

  async createOrGet(submissionId: string, ownerId: string): Promise<{ link: ShareLink; created: boolean }> {
    const [submission] = await this.dataSource.query(
      `SELECT id FROM submissions
        WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND graded_at IS NOT NULL`,
      [submissionId, ownerId],
    );
    // 404 for both "missing" and "not yours" so other students' submissions are not revealed
    if (!submission) throw new NotFoundException({ code: 'SUBMISSION_NOT_FOUND' });

    // Fast path only; two parallel requests can both miss here, and the unique index settles that race below
    const existing = await this.findLiveBySubmission(submissionId);
    if (existing) return { link: existing, created: false };

    for (let attempt = 1; attempt <= MAX_ID_ATTEMPTS; attempt++) {
      const id = generateShortId();
      try {
        // insert(), not save(): save() would UPDATE an existing row if the id collided
        await this.links.insert({ id, submissionId, ownerId });
        await this.refreshCache(id); // overrides a negative-cache entry (version 0) if this id was ever probed
        return { link: await this.links.findOneByOrFail({ id }), created: true };
      } catch (err) {
        const constraint = uniqueViolationConstraint(err);
        if (constraint === 'uq_share_links_submission_live') {
          // Race: a parallel create (double click) won; return its link so create stays idempotent
          const winner = await this.findLiveBySubmission(submissionId);
          if (winner) return { link: winner, created: false };
          continue;
        }
        if (constraint !== 'share_links_pkey') throw err;
        // Short-id collision (~2e-12 per insert): retry with a fresh id
      }
    }
    throw new Error('Could not allocate a unique share link id');
  }

  async getForOwner(submissionId: string, ownerId: string): Promise<ShareLink> {
    const link = await this.findLiveBySubmission(submissionId);
    if (!link || link.ownerId !== ownerId) throw shareLinkNotFound();
    return link;
  }

  async setEnabled(id: string, ownerId: string, enabled: boolean): Promise<ShareLink> {
    // The status <> 'deleted' guard lives inside the UPDATE itself (atomic): a deleted link can never come back
    const result = await this.links
      .createQueryBuilder()
      .update()
      .set({
        status: enabled ? ShareLinkStatus.ACTIVE : ShareLinkStatus.DISABLED,
        // Raw SQL expression: incremented by Postgres, so concurrent updates never lose a bump
        version: () => 'version + 1',
        disabledAt: enabled ? null : () => 'now()',
      })
      .where('id = :id AND owner_id = :ownerId AND status <> :deleted', {
        id, ownerId, deleted: ShareLinkStatus.DELETED,
      })
      .execute();

    if (!result.affected) {
      // 0 rows: missing, not owned, or deleted. Look again only to choose the error code.
      const link = await this.links.findOneBy({ id, ownerId });
      if (link?.status === ShareLinkStatus.DELETED) {
        throw new ConflictException({ code: 'SHARE_LINK_DELETED', message: 'Link đã bị xoá vĩnh viễn' });
      }
      throw shareLinkNotFound();
    }

    // Update the cache BEFORE responding: once the client sees 200 the link has stopped working
    await this.refreshCache(id);
    return this.links.findOneByOrFail({ id });
  }

  async delete(id: string, ownerId: string): Promise<void> {
    const result = await this.links
      .createQueryBuilder()
      .update()
      .set({ status: ShareLinkStatus.DELETED, version: () => 'version + 1', deletedAt: () => 'now()' })
      .where('id = :id AND owner_id = :ownerId AND status <> :deleted', {
        id, ownerId, deleted: ShareLinkStatus.DELETED,
      })
      .execute();

    if (!result.affected) {
      const link = await this.links.findOneBy({ id, ownerId });
      if (link?.status !== ShareLinkStatus.DELETED) throw shareLinkNotFound();
      // Second delete still returns 204 (idempotent); refresh again in case the first cache write failed
    }
    await this.refreshCache(id);
  }

  /** Call from event handlers: submission deleted/regraded, owner account suspended/deleted. */
  async refreshLinks(filter: { submissionId: string } | { ownerId: string }): Promise<void> {
    // `column` is one of two literals chosen here, never user input, so interpolating it is safe
    const [column, value] = 'ownerId' in filter
      ? ['owner_id', filter.ownerId]
      : ['submission_id', filter.submissionId];
    const result = await this.links
      .createQueryBuilder()
      .update()
      .set({ version: () => 'version + 1' })
      .where(`${column} = :value AND status <> :deleted`, { value, deleted: ShareLinkStatus.DELETED })
      .returning(['id'])
      .execute();
    await Promise.all((result.raw as { id: string }[]).map((row) => this.refreshCache(row.id)));
  }

  // ---------- Cache ----------

  private async readCache(id: string): Promise<CachedResolveEntry | null> {
    try {
      const raw = await this.redis.get(CACHE_PREFIX + id);
      if (!raw) return null;
      // Split on the FIRST '|' only: the JSON (essay text, feedback) may contain '|' itself
      const separator = raw.indexOf('|');
      return { version: Number(raw.slice(0, separator)), ...JSON.parse(raw.slice(separator + 1)) };
    } catch (err) {
      // Redis error/timeout → treat as a miss and read the DB: slower but still correct
      this.logger.warn(`share link cache read failed: ${(err as Error).message}`);
      return null;
    }
  }

  private loadOnce(id: string): Promise<CachedResolveEntry> {
    const pending = this.inflightLoads.get(id);
    if (pending) return pending;

    const load = this.loadFromDb(id)
      .then(async (entry) => {
        await this.writeCache(id, entry).catch((err) =>
          this.logger.warn(`share link cache populate failed: ${(err as Error).message}`),
        );
        return entry;
      })
      // Forget the promise once settled (success or error) so the next miss loads fresh data
      .finally(() => this.inflightLoads.delete(id));

    // Registered synchronously, before any await, so requests arriving in the same tick reuse it
    this.inflightLoads.set(id, load);
    return load;
  }

  private async writeCache(id: string, entry: CachedResolveEntry): Promise<void> {
    const { version, ...payload } = entry;
    const ttlMs = CACHE_TTL_MS[entry.outcome];
    const jitterMs = Math.floor(Math.random() * ttlMs * 0.1); // keep keys from expiring together
    await this.redis.setIfNewer(CACHE_PREFIX + id, version, JSON.stringify(payload), ttlMs + jitterMs);
  }

  // Write-through after the DB commit: re-read the LATEST state, then write with the version check.
  // No DEL: DEL leaves a gap where a slow reader can put the old value back (design doc §5.4).
  private async refreshCache(id: string): Promise<void> {
    for (let attempt = 1; attempt <= MAX_REFRESH_ATTEMPTS; attempt++) {
      try {
        await this.writeCache(id, await this.loadFromDb(id));
        return;
      } catch (err) {
        if (attempt === MAX_REFRESH_ATTEMPTS) {
          // The DB is already correct; the stale entry expires within the active TTL (~66s). Alerted on.
          this.logger.error(`share link cache refresh failed id=${maskId(id)}: ${(err as Error).message}`);
          return;
        }
        await sleep(50 * 2 ** attempt); // backoff: 100ms, then 200ms
      }
    }
  }

  private async loadFromDb(id: string): Promise<CachedResolveEntry> {
    const rows: ResolveRow[] = await this.dataSource.query(RESOLVE_QUERY, [id]);
    return toResolveEntry(rows[0]);
  }

  private findLiveBySubmission(submissionId: string): Promise<ShareLink | null> {
    return this.links.findOne({ where: { submissionId, status: Not(ShareLinkStatus.DELETED) } });
  }
}

function shareLinkNotFound(): NotFoundException {
  return new NotFoundException({ code: 'SHARE_LINK_NOT_FOUND', message: 'Không tìm thấy link chia sẻ' });
}

function uniqueViolationConstraint(err: unknown): string | null {
  if (!(err instanceof QueryFailedError)) return null;
  const driverError = err.driverError as { code?: string; constraint?: string };
  return driverError.code === '23505' ? driverError.constraint ?? null : null;
}

function maskId(id: string): string {
  return `${id.slice(0, 4)}*******`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
