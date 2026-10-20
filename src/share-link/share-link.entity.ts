import {
  Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn, ValueTransformer,
} from 'typeorm';

export enum ShareLinkStatus {
  ACTIVE = 'active',
  DISABLED = 'disabled',
  DELETED = 'deleted',
}

// pg returns bigint as string; values here stay < 2^53 so converting to number is safe
const bigintToNumber: ValueTransformer = {
  to: (value?: number) => value,
  from: (value: string | null) => (value === null ? null : Number(value)),
};

@Entity('share_links')
// At most one non-deleted link (active | disabled) per submission
@Index('uq_share_links_submission_live', ['submissionId'], { unique: true, where: `"status" <> 'deleted'` })
@Index('idx_share_links_owner_created', ['ownerId', 'createdAt'])
export class ShareLink {
  // Constraint name is pinned: ShareLinkService.createOrGet detects id collisions by this exact name
  @PrimaryColumn({ type: 'varchar', length: 11, primaryKeyConstraintName: 'share_links_pkey' })
  id!: string;

  @Column({ name: 'submission_id', type: 'uuid' })
  submissionId!: string;

  // Denormalized from submissions.user_id so ownership checks need no JOIN
  @Column({ name: 'owner_id', type: 'uuid' })
  ownerId!: string;

  @Column({ type: 'enum', enum: ShareLinkStatus, enumName: 'share_link_status', default: ShareLinkStatus.ACTIVE })
  status!: ShareLinkStatus;

  // Bumped on EVERY change that affects the resolve result; the cache only accepts higher versions
  @Column({ type: 'bigint', default: 1, transformer: bigintToNumber })
  version!: number;

  @Column({ name: 'view_count', type: 'bigint', default: 0, transformer: bigintToNumber })
  viewCount!: number;

  @Column({ name: 'unique_viewers', type: 'integer', default: 0 })
  uniqueViewers!: number;

  // Raw Redis HyperLogLog bytes, used to restore the unique count if the Redis key is lost.
  // select: false keeps up to 12KB per row out of normal queries; only the flush job reads it (raw SQL).
  @Column({ name: 'unique_viewers_hll', type: 'bytea', nullable: true, select: false })
  uniqueViewersHll!: Buffer | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ name: 'disabled_at', type: 'timestamptz', nullable: true })
  disabledAt!: Date | null;

  @Column({ name: 'deleted_at', type: 'timestamptz', nullable: true })
  deletedAt!: Date | null;
}
