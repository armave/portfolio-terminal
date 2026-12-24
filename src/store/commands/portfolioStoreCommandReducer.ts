import type { PendingMutation, PortfolioState } from '../../types/portfolio';
import { reducePositionTargetPrice } from './positionCommands';

export type PortfolioStoreCommand =
  | { type: 'position-target-price.set'; ticker: string; targetPrice: number }
  | { type: 'rollover-timestamp.set'; timestamp: number }
  | { type: 'pending-mutation.set'; mutation: PendingMutation | null };

/**
 * Pure reducers for small canonical store commands. Financial validation and
 * durable commit ownership remain in PortfolioStore; these reducers only
 * describe the state transition after the command has been accepted.
 */
export function reducePortfolioStoreCommand(
  state: PortfolioState,
  command: PortfolioStoreCommand
): PortfolioState {
  switch (command.type) {
    case 'position-target-price.set': {
      return reducePositionTargetPrice(state, {
        ticker: command.ticker,
        targetPrice: command.targetPrice
      });
    }
    case 'rollover-timestamp.set':
      return { ...state, lastRolloverTimestamp: command.timestamp };
    case 'pending-mutation.set':
      return { ...state, pendingMutation: command.mutation };
  }
}