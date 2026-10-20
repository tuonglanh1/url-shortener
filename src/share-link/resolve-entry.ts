import { ShareLinkStatus } from './share-link.entity';
import { CachedResolveEntry } from './share-link.types';

/** Row shape of the resolve query (share_links LEFT JOIN submissions LEFT JOIN users). */
export interface ResolveRow {
  status: ShareLinkStatus;
  version: string | number;
  owner_id: string;
  submission_id: string | null;
  submission_deleted_at: Date | null;
  type: 'writing' | 'speaking';
  task_type: string;
  prompt: string;
  content: string | null;
  overall_band: string | number;
  criteria_scores: Record<string, number>;
  feedback: string;
  graded_at: Date | string;
  owner_status: 'active' | 'suspended' | 'deleted' | null;
  display_name: string;
}

// LEFT JOINs: a link whose submission or owner row is gone still returns a row, so it resolves to
// `gone` (410) instead of being mistaken for an id that never existed (404).
// One PK lookup computes the whole access decision, which is then cached as a single Redis value.
export const RESOLVE_QUERY = `
  SELECT l.status, l.version, l.owner_id,
         s.id AS submission_id, s.deleted_at AS submission_deleted_at, s.type, s.task_type,
         s.prompt, s.content, s.overall_band, s.criteria_scores, s.feedback, s.graded_at,
         u.status AS owner_status, u.display_name
    FROM share_links l
    LEFT JOIN submissions s ON s.id = l.submission_id
    LEFT JOIN users u ON u.id = l.owner_id
   WHERE l.id = $1`;

/** Decides the resolve outcome for a link. Kept pure so the check order is unit-testable. */
export function toResolveEntry(row: ResolveRow | undefined): CachedResolveEntry {
  if (!row) return { version: 0, outcome: 'not_found' };

  const version = Number(row.version);
  // Permanent states (gone) are checked before temporary ones (disabled/unavailable)
  // so clients learn not to wait for a link that can never come back
  if (
    row.status === ShareLinkStatus.DELETED ||
    !row.submission_id ||
    row.submission_deleted_at ||
    row.owner_status === 'deleted'
  ) {
    return { version, outcome: 'gone' };
  }
  if (row.status === ShareLinkStatus.DISABLED) return { version, outcome: 'disabled' };
  if (row.owner_status !== 'active') return { version, outcome: 'unavailable' };

  return {
    version,
    outcome: 'active',
    ownerId: row.owner_id,
    submission: {
      type: row.type,
      taskType: row.task_type,
      prompt: row.prompt,
      content: row.content,
      overallBand: Number(row.overall_band),
      criteria: row.criteria_scores,
      feedback: row.feedback,
      gradedAt: new Date(row.graded_at).toISOString(),
      authorDisplayName: row.display_name,
    },
  };
}
