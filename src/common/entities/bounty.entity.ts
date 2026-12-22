import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Issue } from './issue.entity';
import { User } from './user.entity';
import { Team } from './team.entity';
import { Escrow } from './escrow.entity';
import { AssetType, BountyDifficulty, BountyStatus } from '../enums';

@Entity('bounties')
@Index('IDX_bounties_deadline_status', ['deadline', 'status'])
@Index('IDX_bounties_claimedById_status', ['claimedById', 'status'])
@Index('IDX_bounties_sponsorId_status', ['sponsorId', 'status'])
@Index('IDX_bounties_status_paid', ['status'], {
  where: `"status" = 'paid'`,
})
@Index('IDX_bounties_paidAt_paid', ['paidAt'], {
  where: `"status" = 'paid' AND "paidAt" IS NOT NULL`,
})
export class Bounty {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // RESTRICT, not CASCADE: a Bounty is a financial record (it may have a
  // funded Escrow attached — see the `escrow` relation below), so deleting
  // its parent Issue must never silently delete it too. Matches the
  // RESTRICT/SET NULL convention used by every other financial relation in
  // this file and in #27's EscrowFkIntegrityAndSponsorId migration. See #53.
  @OneToOne(() => Issue, (issue) => issue.bounty, { onDelete: 'RESTRICT' })
  @JoinColumn()
  issue: Issue;

  @Column()
  issueId: string;

  @ManyToOne(() => User, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn()
  sponsor: User | null;

  @Column({ type: 'varchar', nullable: true })
  @Index('IDX_bounties_sponsorId')
  sponsorId: string | null;

  @ManyToOne(() => User, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn()
  claimedBy: User | null;

  @Column({ type: 'varchar', nullable: true })
  @Index('IDX_bounties_claimedById')
  claimedById: string | null;

  /** Set when the bounty payout is split across a team instead of one contributor. */
  @ManyToOne(() => Team, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn()
  team: Team | null;

  @Column({ type: 'varchar', nullable: true })
  teamId: string | null;

  @Column({ type: 'decimal', precision: 20, scale: 7 })
  amount: string;

  @Column({ type: 'enum', enum: AssetType, default: AssetType.USDC })
  asset: AssetType;

  @Column({
    type: 'enum',
    enum: BountyDifficulty,
    default: BountyDifficulty.INTERMEDIATE,
  })
  difficulty: BountyDifficulty;

  @Column({ type: 'enum', enum: BountyStatus, default: BountyStatus.OPEN })
  status: BountyStatus;

  @Column({ type: 'timestamptz', nullable: true })
  deadline: Date | null;

  // cascade excludes 'remove'/'soft-remove': removing a Bounty entity via the
  // ORM must not also remove its Escrow — the escrow row (and the funds it
  // represents) must outlive the bounty record. See #27.
  @OneToOne(() => Escrow, (escrow) => escrow.bounty, {
    nullable: true,
    cascade: ['insert', 'update'],
  })
  escrow: Escrow | null;

  /**
   * Denormalized copy of escrow.id, set whenever `escrow` is assigned, so
   * services can check funding state without an extra join/relation load.
   */
  @Column({ type: 'varchar', nullable: true })
  escrowId: string | null;

  @Column({ type: 'varchar', nullable: true })
  prUrl: string | null;

  @Column({ type: 'int', nullable: true })
  prNumber: number | null;

  @Column({ type: 'timestamptz', nullable: true })
  claimedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  mergedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  /** Reason given by the party that opened the dispute (#1014). */
  @Column({ type: 'varchar', length: 2000, nullable: true })
  disputeReason: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  disputedAt: Date | null;

  /** The admin's outcome: 'contributor' (paid) or 'sponsor' (refunded). */
  @Column({ type: 'varchar', length: 16, nullable: true })
  disputeResolution: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  disputeResolvedAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  /**
   * Soft-delete marker (#1007). A Bounty is a financial/audit record — state
   * transitions and payment references must survive a "delete", so deletion
   * sets this column instead of removing the row. TypeORM's repository
   * `find*` methods and `createQueryBuilder` both exclude rows where this is
   * set automatically (unless `.withDeleted()` is used), so existing reads
   * filter soft-deleted bounties out with no call-site changes required.
   */
  @DeleteDateColumn({ type: 'timestamptz' })
  deletedAt: Date | null;
}
