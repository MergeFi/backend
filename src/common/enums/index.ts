export enum UserRole {
  CONTRIBUTOR = 'contributor',
  MAINTAINER = 'maintainer',
  SPONSOR = 'sponsor',
  /** Platform administrator. Granted only through the admin API (#1013). */
  ADMIN = 'admin',
}

export enum IssueState {
  OPEN = 'open',
  CLOSED = 'closed',
}

/**
 * Lifecycle of a paid issue (bounty).
 *
 * open        -> funds not yet locked, issue published as paid
 * funded      -> sponsor funded the escrow contract for this bounty
 * claimed     -> a contributor was assigned / claimed the work
 * in_review   -> a PR has been opened against the linked issue
 * merged      -> the linked PR was merged on GitHub
 * paid        -> escrow release succeeded, contributor(s) paid
 * refunded    -> escrow refunded back to sponsor (e.g. abandoned)
 * expired     -> deadline passed with no claim/merge
 */
export enum BountyStatus {
  OPEN = 'open',
  FUNDED = 'funded',
  CLAIMED = 'claimed',
  IN_REVIEW = 'in_review',
  MERGED = 'merged',
  RELEASE_FAILED = 'release_failed',
  PAID = 'paid',
  REFUNDED = 'refunded',
  EXPIRED = 'expired',
  /** A sponsor or claimant opened a dispute; an admin resolves it (#1014). */
  DISPUTED = 'disputed',
}

export enum BountyDifficulty {
  BEGINNER = 'beginner',
  INTERMEDIATE = 'intermediate',
  ADVANCED = 'advanced',
  EXPERT = 'expert',
}

export enum AssetType {
  USDC = 'USDC',
  XLM = 'XLM',
}

export enum EscrowStatus {
  PENDING = 'pending',
  LOCKED = 'locked',
  RELEASED = 'released',
  REFUNDED = 'refunded',
  FAILED = 'failed',
  /**
   * On-chain release succeeded but the contract's reported stroop total
   * diverges from the locally recorded total (#814). The reconciliation job
   * must resolve this before the escrow transitions to RELEASED.
   */
  RECONCILIATION_PENDING = 'reconciliation_pending',
  DRY_RUN = 'dry_run',
}

export enum EscrowAction {
  FUND = 'fund',
  RELEASE = 'release',
  REFUND = 'refund',
  SPLIT_RELEASE = 'split_release',
}

export enum PaymentStatus {
  PENDING = 'pending',
  SUBMITTED = 'submitted',
  CONFIRMED = 'confirmed',
  FAILED = 'failed',
  DRY_RUN = 'dry_run',
}

export enum MilestoneStatus {
  OPEN = 'open',
  FUNDED = 'funded',
  IN_PROGRESS = 'in_progress',
  COMPLETED = 'completed',
  CLOSED = 'closed',
}

export enum MaintenancePoolStatus {
  ACTIVE = 'active',
  PAUSED = 'paused',
  CLOSED = 'closed',
}

export enum WebhookEventStatus {
  RECEIVED = 'received',
  PROCESSED = 'processed',
  IGNORED = 'ignored',
  FAILED = 'failed',
  /** Payload didn't have the shape its handler required; no business logic ran (#28). */
  INVALID_PAYLOAD = 'invalid_payload',
}

/**
 * processing -> a request with this key is currently executing; a second
 *               request with the same key while still processing is
 *               rejected (409) rather than racing into a duplicate
 *               execution.
 * completed  -> the underlying mutation ran to completion (success or a
 *               deterministic 4xx client error) and its outcome is cached;
 *               a repeat request with the same key replays it verbatim
 *               instead of re-executing.
 */
export enum IdempotencyKeyStatus {
  PROCESSING = 'processing',
  COMPLETED = 'completed',
}
