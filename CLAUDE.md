# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A NestJS 10 service for sharing YouPass (IELTS) submissions via short URLs `youpass.vn/s/:id`. It uses PostgreSQL (TypeORM 0.3) and Redis (ioredis 5). The design doc [docs/share-link-design.md](docs/share-link-design.md) is the source of truth for every decision: ID length, status codes, TTLs, revocation latency, and view-count accuracy. It is written in Vietnamese. When behaviour changes, update the doc together with the code.

## Commands

```bash
npm run build                    # nest build → dist/
npm run typecheck                # tsc --noEmit (includes *.spec.ts)
npm test                         # jest, specs live next to source as src/**/*.spec.ts
npx jest src/share-link/share-link.spec.ts -t "toResolveEntry"   # single file / single test
docker compose up -d             # PostgreSQL 16 + Redis 7 (AOF everysec, volatile-lru)
set -a && source .env && set +a  # env is read from process.env; there is no dotenv loader
npm run migration:run            # TypeORM CLI via src/database/data-source.ts
npm run start:dev
```

There is no linter configured. Unit tests cover only pure logic. Anything touching Redis or Postgres has no automated test, and no e2e setup exists.

## Architecture

All feature code lives in `src/share-link/`. `src/auth/` (HS256 JWT, `req.user = { id: sub }`) is a stand-in for the real YouPass auth. `src/database/migrations/1760700000000-*` creates minimal `users`/`submissions` tables for local use only; in production those tables belong to the main backend.

The invariants below span several files. Keep them intact:

- **Resolve is cache-aside, every state change is write-through with a version guard.** Redis key `sl:v1:{id}` holds `"<version>|<json>"`, and the JSON is the *precomputed resolve outcome*: `share_links` JOIN `submissions` JOIN `users`, decided in `resolve-entry.ts`. Cache writes go only through the `setIfNewer` Lua script in `share-link.service.ts`.
  - Never `DEL` a cache key to invalidate it. Re-read the DB after commit and call `refreshCache(id)`. DEL reopens the race where a slow reader writes a stale `active` entry back.
  - Any change that alters a resolve result must bump `share_links.version`. This includes changes in *other* tables (submission deleted or regraded, owner suspended), which go through `refreshLinks({ ownerId | submissionId })`. Otherwise the cache will reject the refresh.
  - `not_found` is negative-cached at version 0, so creating a link calls `refreshCache` to override it.
- **Outcome order** in `toResolveEntry`: permanent (`gone` → 410) before temporary (`disabled` / `unavailable` → 403), then `active`. Malformed IDs return 404 before touching Redis.
- **Short IDs** are 11-char base62 from `crypto.randomBytes` with rejection sampling. Inserts must use `repository.insert()`, never `save()`: `save()` would UPDATE an existing row if IDs collided. Collisions are detected by constraint name (`share_links_pkey` → retry; `uq_share_links_submission_live` → return the concurrent winner). These names are pinned in both the migration and the entity, so renaming one breaks the retry logic.
- **One live link per submission** (partial unique index `WHERE status <> 'deleted'`). `deleted` is terminal. The guard lives inside the `UPDATE ... WHERE status <> 'deleted'` statement, not in an application-level check.
- **View counting never blocks a read.** `ViewCounterService.recordView` is fire-and-forget: one Lua script does dedupe (`SET NX`, 30-min window), `HINCRBY` into `sl:views:pending`, and `PFADD` into a per-link HyperLogLog.
  - The dedupe identity is userId, else the cookie `yp_vid`, else IP+UA on a first visit (when it also marks the newly issued visitorId). The controller issues the cookie *before* calling resolve so this works.
  - The `@Interval(30s)` flush holds a Redis lock and runs `RENAMENX pending → flushing`. A `batch_id` stored in the hash is inserted into `share_link_view_flushes` in the same transaction as the `UPDATE`, which keeps retries exactly-once. HLL bytes are persisted to `unique_viewers_hll` and `PFMERGE`d back if the Redis key expired.
- **Redis failure degrades, never fails**: cache reads fall back to the DB, and the rate limit fails open. `commandTimeout` is 30ms (`src/redis/redis.module.ts`). Lua scripts touch multiple keys, so they assume a single Redis primary. Moving to Redis Cluster needs `{linkId}` hash tags (design doc §11).
- **Public resolve** (`GET /api/s/:id`) returns JSON with `Cache-Control: private, no-store`. It never redirects and never exposes internal IDs. Rate limiting (`resolve-rate-limit.guard.ts`) allows 120 req/min per IP and blocks for 1h after 30 404s in 10 min. Owner endpoints return 404 for "not yours".
