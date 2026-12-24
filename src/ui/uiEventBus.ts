/** Typed in-process UI channel. Use application controllers for commands and state; keep only transient UI notifications and requests here. */
export interface UiEventPayloads {
  'auth:visibility': { isOpen: boolean };
  'settings:backup-import-request': undefined;
  'market:depth-request': { ticker: string };
  'margin:intelligence-request': { ticker?: string; refresh?: boolean };
  'scenario:exit-comparison-request': { ticker?: string };
  'scenario:buy-more-request': { ticker?: string };
  'app:startup-state': { visible: boolean; failed: boolean };
  'app:startup-overlay-dismissed': undefined;
  'app:initial-workspace-sync-settled': undefined;
  'settings:refresh-interval-changed': { intervalMs: number };
}

export type UiEventName = keyof UiEventPayloads;

export interface UiEvent<Detail = unknown> {
  readonly type: UiEventName;
  readonly detail: Detail;
}

type AnyUiEventListener = (event: UiEvent<unknown>) => void;
const listeners = new Map<UiEventName, Set<AnyUiEventListener>>();

/** Publish a transient UI notification to a snapshot of the active subscribers. */
export function emitUiEvent<K extends UiEventName>(
  type: K,
  ...args: UiEventPayloads[K] extends undefined ? [detail?: undefined] : [detail: UiEventPayloads[K]]
): void {
  const bucket = listeners.get(type);
  if (!bucket?.size) return;

  const detail = args[0] as UiEventPayloads[K];
  const event: UiEvent<UiEventPayloads[K]> = { type, detail };
  [...bucket].forEach((listener) => listener(event as UiEvent<unknown>));
}

export function addUiEventListener<K extends UiEventName>(
  type: K,
  listener: (event: UiEvent<UiEventPayloads[K]>) => void
): void {
  const bucket = listeners.get(type) ?? new Set<AnyUiEventListener>();
  bucket.add(listener as unknown as AnyUiEventListener);
  listeners.set(type, bucket);
}

export function removeUiEventListener<K extends UiEventName>(
  type: K,
  listener: (event: UiEvent<UiEventPayloads[K]>) => void
): void {
  const bucket = listeners.get(type);
  if (!bucket) return;
  bucket.delete(listener as unknown as AnyUiEventListener);
  if (bucket.size === 0) listeners.delete(type);
}
