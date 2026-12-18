import { BountyStatus } from '../common/enums';

/**
 * Valid forward transitions for a bounty's lifecycle:
 *
 *   open -> funded -> claimed -> in_review -> merged -> paid
 *   (open|funded|claimed|in_review) -> refunded
 *   (claimed|in_review) -> disputed -> (merged|refunded)
 *   (open|funded|claimed) -> expired -> refunded
 *
 * A merged bounty can never be refunded: the work was delivered and accepted (#795).
 * A stuck merge goes through release_failed and is retried, never refunded.
 */
export const BOUNTY_TRANSITIONS: Record<BountyStatus, BountyStatus[]> = {
  [BountyStatus.OPEN]: [
    BountyStatus.FUNDED,
    BountyStatus.EXPIRED,
    BountyStatus.REFUNDED,
  ],
  [BountyStatus.FUNDED]: [
    BountyStatus.CLAIMED,
    BountyStatus.EXPIRED,
    BountyStatus.REFUNDED,
  ],
  [BountyStatus.CLAIMED]: [
    BountyStatus.IN_REVIEW,
    BountyStatus.EXPIRED,
    BountyStatus.REFUNDED,
    BountyStatus.DISPUTED,
  ],
  [BountyStatus.IN_REVIEW]: [
    BountyStatus.MERGED,
    BountyStatus.CLAIMED,
    BountyStatus.REFUNDED,
    BountyStatus.DISPUTED,
  ],
  // An admin resolves a dispute either way: for the contributor it goes to MERGED
  // and is paid, for the sponsor it is refunded (#1014).
  [BountyStatus.DISPUTED]: [BountyStatus.MERGED, BountyStatus.REFUNDED],
  [BountyStatus.MERGED]: [BountyStatus.PAID, BountyStatus.RELEASE_FAILED],
  [BountyStatus.RELEASE_FAILED]: [BountyStatus.MERGED, BountyStatus.REFUNDED],
  [BountyStatus.PAID]: [],
  [BountyStatus.REFUNDED]: [],
  [BountyStatus.EXPIRED]: [BountyStatus.REFUNDED],
};

export class InvalidBountyTransitionError extends Error {
  constructor(from: BountyStatus, to: BountyStatus) {
    super(`Cannot transition bounty from "${from}" to "${to}"`);
    this.name = 'InvalidBountyTransitionError';
  }
}

export function canTransition(from: BountyStatus, to: BountyStatus): boolean {
  return BOUNTY_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: BountyStatus, to: BountyStatus): void {
  if (!canTransition(from, to)) {
    throw new InvalidBountyTransitionError(from, to);
  }
}
