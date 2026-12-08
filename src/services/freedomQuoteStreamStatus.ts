export type FreedomQuoteStreamStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'blocked'
  | 'paused_market_closed';

export interface FreedomQuoteStreamStatusSnapshot {
  status: FreedomQuoteStreamStatus;
  message: string | null;
  updatedAt: number;
}

let snapshot: FreedomQuoteStreamStatusSnapshot = {
  status: 'disconnected',
  message: null,
  updatedAt: 0
};
const listeners = new Set<(value: Readonly<FreedomQuoteStreamStatusSnapshot>) => void>();

export function getFreedomQuoteStreamStatus(): Readonly<FreedomQuoteStreamStatusSnapshot> {
  return { ...snapshot };
}

export function setFreedomQuoteStreamStatus(
  status: FreedomQuoteStreamStatus,
  message?: string
): void {
  snapshot = {
    status,
    message: typeof message === 'string' && message.trim() ? message.trim().slice(0, 240) : null,
    updatedAt: Date.now()
  };
  listeners.forEach(listener => listener(getFreedomQuoteStreamStatus()));
}

export function subscribeFreedomQuoteStreamStatus(
  listener: (value: Readonly<FreedomQuoteStreamStatusSnapshot>) => void
): () => void {
  listeners.add(listener);
  listener(getFreedomQuoteStreamStatus());
  return () => listeners.delete(listener);
}

export function resetFreedomQuoteStreamStatus(): void {
  snapshot = { status: 'disconnected', message: null, updatedAt: Date.now() };
  listeners.forEach(listener => listener(getFreedomQuoteStreamStatus()));
}
