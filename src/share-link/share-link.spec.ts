import { toResolveEntry, ResolveRow } from './resolve-entry';
import { ShareLinkStatus } from './share-link.entity';
import { generateShortId, SHORT_ID_PATTERN } from './short-id';

describe('generateShortId', () => {
  it('produces 11-char base62 ids', () => {
    for (let i = 0; i < 1000; i++) expect(generateShortId()).toMatch(SHORT_ID_PATTERN);
  });

  it('does not repeat across a large sample', () => {
    const ids = new Set(Array.from({ length: 50_000 }, () => generateShortId()));
    expect(ids.size).toBe(50_000);
  });
});

describe('toResolveEntry', () => {
  const activeRow: ResolveRow = {
    status: ShareLinkStatus.ACTIVE,
    version: '3',
    owner_id: 'owner-1',
    submission_id: 'sub-1',
    submission_deleted_at: null,
    type: 'writing',
    task_type: 'task2',
    prompt: 'Some people think...',
    content: 'Essay body',
    overall_band: '6.5',
    criteria_scores: { TR: 6, CC: 7, LR: 6.5, GRA: 6.5 },
    feedback: 'Good structure',
    graded_at: '2026-10-16T10:00:00Z',
    owner_status: 'active',
    display_name: 'Lan P.',
  };

  it('returns not_found with version 0 for a missing link', () => {
    expect(toResolveEntry(undefined)).toEqual({ version: 0, outcome: 'not_found' });
  });

  it('returns the public payload for an active link', () => {
    const entry = toResolveEntry(activeRow);
    expect(entry.outcome).toBe('active');
    expect(entry.version).toBe(3);
    expect(entry.submission?.overallBand).toBe(6.5);
  });

  it('maps disabled and suspended owner to temporary outcomes', () => {
    expect(toResolveEntry({ ...activeRow, status: ShareLinkStatus.DISABLED }).outcome).toBe('disabled');
    expect(toResolveEntry({ ...activeRow, owner_status: 'suspended' }).outcome).toBe('unavailable');
  });

  it('reports permanent states before temporary ones', () => {
    expect(toResolveEntry({ ...activeRow, status: ShareLinkStatus.DELETED }).outcome).toBe('gone');
    expect(
      toResolveEntry({ ...activeRow, status: ShareLinkStatus.DISABLED, submission_deleted_at: new Date() }).outcome,
    ).toBe('gone');
    expect(toResolveEntry({ ...activeRow, owner_status: 'deleted' }).outcome).toBe('gone');
  });
});
