import { Controller, type MessageEvent, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { RealtimeService } from './realtime.service';

@Controller('realtime')
export class RealtimeController {
  constructor(private readonly realtime: RealtimeService) {}

  /** SSE stream of bounty lifecycle transitions (GET /api/realtime/bounties). */
  @Sse('bounties')
  bountyUpdates(): Observable<MessageEvent> {
    return this.realtime.bountyStream();
  }
}
