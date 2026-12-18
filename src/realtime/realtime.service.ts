import { Injectable, type MessageEvent } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Observable, Subject } from 'rxjs';
import {
  BOUNTY_STATE_CHANGED_EVENT,
  type BountyStateChangedEvent,
} from '../bounties/bounty-notifications.events';

/**
 * Bridges in-process domain events onto Server-Sent Event streams (#1012).
 * Only bounty state transitions are forwarded so far; escrow release/refund
 * events are not emitted by EscrowService yet.
 */
@Injectable()
export class RealtimeService {
  private readonly bountyUpdates = new Subject<MessageEvent>();

  @OnEvent(BOUNTY_STATE_CHANGED_EVENT)
  handleBountyStateChanged(event: BountyStateChangedEvent): void {
    this.bountyUpdates.next({
      type: BOUNTY_STATE_CHANGED_EVENT,
      data: event,
    });
  }

  bountyStream(): Observable<MessageEvent> {
    return this.bountyUpdates.asObservable();
  }
}
