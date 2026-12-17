import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  BOUNTY_STATE_CHANGED_EVENT,
  type BountyStateChangedEvent,
} from './bounty-notifications.events';

export interface BountyNotificationRecord {
  bountyId: string;
  previousStatus: string;
  newStatus: string;
  recipients: string[];
  message: string;
  occurredAt: string;
}

const MAX_RECENT_NOTIFICATIONS = 200;

/**
 * Listens for bounty lifecycle transitions and dispatches in-app/log
 * notifications to relevant participants (sponsor and claimant) (#964).
 */
@Injectable()
export class BountyNotificationsService {
  private readonly logger = new Logger(BountyNotificationsService.name);
  private readonly recent: BountyNotificationRecord[] = [];

  @OnEvent(BOUNTY_STATE_CHANGED_EVENT)
  handleStateChanged(event: BountyStateChangedEvent): BountyNotificationRecord {
    const recipients = [event.sponsorId, event.claimedById].filter(
      (id): id is string => Boolean(id),
    );
    const uniqueRecipients = [...new Set(recipients)];
    const message = `Bounty ${event.bountyId} transitioned from ${event.previousStatus} to ${event.newStatus}`;

    const record: BountyNotificationRecord = {
      bountyId: event.bountyId,
      previousStatus: event.previousStatus,
      newStatus: event.newStatus,
      recipients: uniqueRecipients,
      message,
      occurredAt: event.occurredAt,
    };

    this.recent.unshift(record);
    if (this.recent.length > MAX_RECENT_NOTIFICATIONS) {
      this.recent.length = MAX_RECENT_NOTIFICATIONS;
    }

    this.logger.log(`${message} (recipients: ${uniqueRecipients.join(', ') || 'none'})`);
    return record;
  }

  getRecentNotifications(userId?: string): BountyNotificationRecord[] {
    if (!userId) return [...this.recent];
    return this.recent.filter((n) => n.recipients.includes(userId));
  }
}
