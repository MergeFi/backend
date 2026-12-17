import { BountyStatus } from '../common/enums';

/** Emitted whenever a bounty changes lifecycle state. */
export const BOUNTY_STATE_CHANGED_EVENT = 'bounty.state.changed';

export interface BountyStateChangedEvent {
  bountyId: string;
  issueId: string;
  previousStatus: BountyStatus;
  newStatus: BountyStatus;
  sponsorId: string;
  claimedById: string | null;
  occurredAt: string;
}
