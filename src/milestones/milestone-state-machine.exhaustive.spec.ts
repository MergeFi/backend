import { MilestoneStatus } from '../common/enums';
import {
  assertTransition,
  canTransition,
  InvalidMilestoneTransitionError,
  MILESTONE_TRANSITIONS,
} from './milestone-state-machine';

const ALL = Object.values(MilestoneStatus) as MilestoneStatus[];

describe('milestone state machine exhaustive transitions', () => {
  it('matches MILESTONE_TRANSITIONS for every status pair', () => {
    for (const from of ALL) {
      for (const to of ALL) {
        const expected = MILESTONE_TRANSITIONS[from].includes(to);
        expect(canTransition(from, to)).toBe(expected);
      }
    }
  });

  it('allows funded -> closed and in_progress -> closed', () => {
    expect(canTransition(MilestoneStatus.FUNDED, MilestoneStatus.CLOSED)).toBe(true);
    expect(canTransition(MilestoneStatus.IN_PROGRESS, MilestoneStatus.CLOSED)).toBe(true);
  });

  it('rejects backward transitions', () => {
    expect(canTransition(MilestoneStatus.FUNDED, MilestoneStatus.OPEN)).toBe(false);
    expect(canTransition(MilestoneStatus.IN_PROGRESS, MilestoneStatus.FUNDED)).toBe(false);
    expect(canTransition(MilestoneStatus.IN_PROGRESS, MilestoneStatus.OPEN)).toBe(false);
  });

  it('rejects skipping funded or in_progress', () => {
    expect(canTransition(MilestoneStatus.OPEN, MilestoneStatus.IN_PROGRESS)).toBe(false);
    expect(canTransition(MilestoneStatus.FUNDED, MilestoneStatus.COMPLETED)).toBe(false);
  });

  it('rejects self-transitions', () => {
    for (const status of ALL) {
      expect(canTransition(status, status)).toBe(false);
    }
  });

  it('rejects every transition out of CLOSED and COMPLETED', () => {
    for (const terminal of [MilestoneStatus.CLOSED, MilestoneStatus.COMPLETED]) {
      for (const to of ALL) {
        expect(canTransition(terminal, to)).toBe(false);
      }
    }
  });

  it('assertTransition throws the typed error with a readable message', () => {
    expect(() =>
      assertTransition(MilestoneStatus.CLOSED, MilestoneStatus.OPEN),
    ).toThrow(InvalidMilestoneTransitionError);
    expect(() =>
      assertTransition(MilestoneStatus.CLOSED, MilestoneStatus.OPEN),
    ).toThrow(/Cannot transition milestone from/);
  });
});
