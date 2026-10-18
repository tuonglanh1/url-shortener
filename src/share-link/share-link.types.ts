import { Result } from 'ioredis';

export type ResolveOutcome = 'active' | 'disabled' | 'unavailable' | 'gone' | 'not_found';

export interface PublicSubmission {
  type: 'writing' | 'speaking';
  taskType: string;
  prompt: string;
  content: string | null;
  overallBand: number;
  criteria: Record<string, number>;
  feedback: string;
  gradedAt: string;
  authorDisplayName: string;
}

// Stored in Redis as "<version>|<json without version>"
export interface CachedResolveEntry {
  version: number;
  outcome: ResolveOutcome;
  ownerId?: string;
  submission?: PublicSubmission;
}

export interface ViewerContext {
  userId?: string;
  visitorId: string;
  visitorIdIsNew: boolean; // true = request carried no cookie, visitorId was just issued
  ip: string;
  userAgent?: string;
}

declare module 'ioredis' {
  interface RedisCommander<Context> {
    setIfNewer(key: string, version: number, payload: string, ttlMs: number): Result<number, Context>;
    recordShareView(
      primaryKey: string, visitorKey: string, pendingKey: string, hllKey: string, dirtyKey: string,
      linkId: string, dedupeSec: number, uniqueElement: string, markVisitor: string, hllTtlSec: number,
    ): Result<number, Context>;
  }
}
