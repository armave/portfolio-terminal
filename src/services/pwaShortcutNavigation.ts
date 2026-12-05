import { canAccessPortfolioView, type AccountRole } from '../domain/accountPermissions';

export const PWA_SHORTCUT_QUERY_PARAM = 'pt-shortcut';

export type PwaShortcutIntent = 'overview' | 'balance' | 'activity' | 'settings';

/** Read only recognized app-icon shortcut intents from the current query string. */
export function readPwaShortcutIntent(search: string): PwaShortcutIntent | null {
  const requested = new URLSearchParams(search).get(PWA_SHORTCUT_QUERY_PARAM);
  switch (requested) {
    case 'overview':
    case 'balance':
    case 'activity':
    case 'settings':
      return requested;
    default:
      return null;
  }
}

/**
 * Resolve launcher intents against the authenticated role. History is
 * intentionally role-relative: admins see Closed History and guests see only
 * their assigned Guest History. Overview also falls back to the guest Balance.
 */
export function resolvePwaShortcutView(
  intent: PwaShortcutIntent,
  role: AccountRole | null | undefined
): string | null {
  if (role !== 'admin' && role !== 'guest') return null;

  const view = intent === 'overview'
    ? role === 'admin' ? 'COMBINED' : 'BALANCE'
    : intent === 'balance'
      ? 'BALANCE'
      : intent === 'activity'
        ? role === 'admin' ? 'CLOSED_HISTORY' : 'GUEST_HISTORY'
        : 'SETTINGS';

  return canAccessPortfolioView(role, view) ? view : null;
}

/** Remove the one-shot shortcut intent while preserving unrelated URL state. */
export function stripPwaShortcutIntentFromUrl(href: string): string {
  const url = new URL(href);
  url.searchParams.delete(PWA_SHORTCUT_QUERY_PARAM);
  return url.pathname + url.search + url.hash;
}
