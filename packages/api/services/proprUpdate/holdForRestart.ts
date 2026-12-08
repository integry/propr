import { RESTART_HOLD_SWITCH_MARGIN_MS } from '@propr/shared';
import { FlyUpdateError, requireRunningWorkConfirmed } from './flyUpdateError.js';
import { RestartHoldActiveError, type RestartGate, type RestartHold } from './restartGate.js';

/** How often a restart hold that lapsed before the switch is taken again. */
const RESTART_HOLD_ATTEMPTS = 2;
/** A hold that could not be kept until the switch: no better than one that could not be taken. */
const UNHELD: RestartHold = {
  id: null, work: { blockers: null, unreadable: [] }, held: false, expiresAt: null, remainingMs: () => 0, release: async () => undefined,
};

/**
 * Holds new work back, then checks what runs now (after every other await of
 * the operation, right before the switch). A refusal releases the hold.
 * Refused while another update or rollback holds the restart: that one may
 * be switching the Machine right now. A hold without the time left to
 * outlast the switch (it lapsed, or is about to) no longer keeps new work
 * from starting: it is taken, and work checked, again; one that cannot be
 * kept counts as a hold that could not be taken (the restart needs confirming).
 */
export async function holdForRestart(
  gate: Pick<RestartGate, 'hold'>,
  confirmed: boolean,
  action: 'update' | 'rollback',
): Promise<RestartHold> {
  for (let attempt = 1; ; attempt += 1) {
    let hold: RestartHold;
    try {
      hold = await gate.hold();
    } catch (error) {
      if (error instanceof RestartHoldActiveError) throw new FlyUpdateError('RESTART_IN_PROGRESS', 409, error.message);
      throw error;
    }
    if (hold.held && hold.remainingMs() < RESTART_HOLD_SWITCH_MARGIN_MS) {
      await hold.release();
      if (attempt < RESTART_HOLD_ATTEMPTS) continue;
      hold = UNHELD;
    }
    try {
      requireRunningWorkConfirmed(hold.work, confirmed, action);
    } catch (error) {
      await hold.release();
      throw error;
    }
    return hold;
  }
}
