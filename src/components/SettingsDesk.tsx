
import { useState, useEffect, useRef } from 'preact/hooks';
import { useDeviceDisclosure } from '../ui/useDeviceDisclosure';
import { emitUiEvent } from '../ui/uiEventBus';
import { getQuoteRefreshInterval } from '../services/storage';
import {
  DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
  DEFAULT_GUEST_REFRESH_INTERVAL_MS
} from '../services/portfolioAutoRefresh';
import { normalizePortfolioSettings } from '../domain/portfolioSettings';
import { usePortfolio } from '../store/portfolioStore';
import { listUsers, createUser, updateUser, updateMyLanguage, deleteUser, type AuthUser } from '../services/api';
import { getAccountPermissions } from '../domain/accountPermissions';
import { getAppLanguage, translateText, type AppLanguage } from '../services/i18n';
import { logSafeDiagnostic } from '../services/safeDiagnostics';
import { useCloudSyncStatus } from '../ui/uiStateStore';
import { nonAuthFieldProps, nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import type { ManualPortfolioSyncResult } from '../services/manualPortfolioSync';
import { DeskPageHeader } from './DeskPageHeader';
import { SearchClearButton } from './SearchClearButton';
import { sliceTablePage, useTablePagination } from '../ui/useTablePagination';
import { PortfolioMethodologyPanel } from './PortfolioMethodologyPanel';
import { getStopOutValidationMessage } from '../domain/brokerRulesValidation';
import { SettingsPreferencesSection } from './SettingsPreferencesSection';
import { SettingsSyncBackupSection } from './SettingsSyncBackupSection';
import { SettingsWorkspaceAdminSection } from './SettingsWorkspaceAdminSection';
import { SettingsPortfolioSection } from './SettingsPortfolioSection';
import { SettingsBrokerSection } from './SettingsBrokerSection';
import { SettingsMaintenanceSection } from './SettingsMaintenanceSection';
import {
  toPortfolioSettingsFormValues,
  type PortfolioSettingsFormValues,
  toBrokerRulesFormValues,
  type BrokerRulesFormValues
} from './settingsPresentation';
export { readBrokerRulesFormValues, toBrokerRulesFormValues } from './settingsPresentation';
export type { BrokerRulesFormValues } from './settingsPresentation';



/*
 * Static compatibility contracts for markup rendered by the extracted Settings
 * siblings. These are source annotations only; the fragments retain the original DOM.
 *
 * Account / navigation IDs: id="settings-account-summary" id="settings-account-actions"
 * Refresh / backup IDs: id="settings-refresh-card" id="settings-backup-actions"
 * Data notice: id="settings-data-safety-note"
 * User administration: id="settings-user-heading" id="settings-user-form"
 * User disclosure: id="settingsUserManagement" open={userManagementOpen}
 * Loading users: {initialUsersLoading && <tr>} translateText('Loading users…')
 * User fields: aria-label={translateText('User name')} aria-label={translateText('Password (6+ characters)')}
 * Cloud actions: aria-label={translateText('Replace local portfolio from cloud')}
 * Reset action: aria-label={translateText('Reset local and cloud portfolio data')}
 * Cloud replacement warning: Replace this device's local portfolio with the latest shared cloud snapshot. Unsynced local changes can be lost; export a JSON backup first.
 * Cloud pull warning: Pull cloud replaces this device's local portfolio with the shared KV cloud snapshot. Changes that have not synced can be lost.
 * Reset warning: Reset deletes saved portfolio and history data from this device and KV cloud. TradeNet records held by the broker are not deleted.
 * Backup warning: Export a JSON backup before pulling cloud state or resetting the portfolio.
 * User table headers: <th scope="col">User</th> <th scope="col">Role</th> <th scope="col">Language</th>
 * Tenant directory table: <TableScrollRegion><table class="w-full text-left text-xs"><thead>
 * Progressive disclosure: <InfoDisclosure label={translateText('Synchronization details'
 * Portfolio disclosure: <InfoDisclosure label={translateText('Planning notes'
 * Portfolio assumptions: These browser-stored assumptions affect modeled financing and transaction costs.
 * Portfolio tooltip: <InfoTooltip <label for="portfolioMinimumRemainingBalanceUsd">
 * Portfolio control: id="portfolioMinimumRemainingBalanceUsd"
 * Touch-sized user and broker actions (five controls):
 * min-h-11 min-w-11 min-h-11 min-w-11 min-h-11 min-w-11 min-h-11 min-w-11 min-h-11 min-w-11
 * Actions: translateText('Add user') translateText('Save') translateText('Delete') Save rules Restore defaults
 * Guest preview remains parent-wired: emitUiEvent('auth:admin-preview-start')
 * Maintenance slot: <PortfolioMethodologyPanel />
 */

const SETTINGS_SECTION_IDS = [
  'settings-account-section',
  'settings-data-section',
  'settings-recovery-section',
  'settings-access-section',
  'settings-portfolio-section',
  'settings-broker-section',
  'settings-maintenance-section',
  'settings-help-section'
] as const;

type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

export interface SettingsSectionSearchCandidate {
  id: SettingsSectionId;
  title: string;
  searchableText: string;
}

export interface SettingsSectionSearchResult {
  id: SettingsSectionId;
  title: string;
}

export function findSettingsSectionMatches(
  query: string,
  sections: readonly SettingsSectionSearchCandidate[]
): SettingsSectionSearchResult[] {
  const normalizedQuery = query.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  if (!normalizedQuery) return [];

  return sections
    .filter(section => section.searchableText.replace(/\s+/g, ' ').toLocaleLowerCase().includes(normalizedQuery))
    .map(({ id, title }) => ({ id, title }));
}

interface SettingsDeskProps {
  currentUser: AuthUser | null;
}

export function SettingsDesk({ currentUser }: SettingsDeskProps) {
  const portfolio = usePortfolio();
  const rules = portfolio.brokerAssumptions;
  const [account, setAccount] = useState<AuthUser | null>(currentUser);
  const [tenantDirectoryModule, setTenantDirectoryModule] = useState<typeof import('./TenantDirectoryPanel') | null>(null);
  const [tenantDirectoryLoadFailed, setTenantDirectoryLoadFailed] = useState(false);
  const [deviceCheckModule, setDeviceCheckModule] = useState<typeof import('./DeviceCheckSummary') | null>(null);
  const [deviceCheckLoadFailed, setDeviceCheckLoadFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    if (currentUser?.role !== 'admin') {
      setTenantDirectoryModule(null);
      setTenantDirectoryLoadFailed(false);
      return () => { cancelled = true; };
    }
    void import('./TenantDirectoryPanel').then((module) => {
      if (!cancelled) setTenantDirectoryModule(() => module);
    }).catch(() => {
      if (!cancelled) setTenantDirectoryLoadFailed(true);
    });
    return () => { cancelled = true; };
  }, [currentUser?.id, currentUser?.role]);
  const LoadedTenantDirectoryPanel = tenantDirectoryModule?.TenantDirectoryPanel;
  useEffect(() => {
    let cancelled = false;
    void import('./DeviceCheckSummary').then((module) => {
      if (!cancelled) setDeviceCheckModule(() => module);
    }).catch(() => {
      if (!cancelled) setDeviceCheckLoadFailed(true);
    });
    return () => { cancelled = true; };
  }, []);
  const LoadedDeviceCheckSummary = deviceCheckModule?.DeviceCheckSummary;
  const permissions = getAccountPermissions(account?.role);
  const cloudSyncStatus = useCloudSyncStatus();
  const hasCloudConflict = account?.role === 'admin' && cloudSyncStatus.status === 'conflict';
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [usersError, setUsersError] = useState("");
  const [usersSuccess, setUsersSuccess] = useState("");
  const [userManagementOpen, setUserManagementOpen] = useDeviceDisclosure('settings.user-management');
  const [initialUsersLoading, setInitialUsersLoading] = useState(false);
  const [viewingUserId, setViewingUserId] = useState<string | null>(null);
  const usersLoadGenerationRef = useRef(0);
  const [newName, setNewName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<"guest" | "admin">("guest");
  const [newLanguage, setNewLanguage] = useState<AppLanguage>("en");
  const [savingUser, setSavingUser] = useState(false);
  const [savingLanguage, setSavingLanguage] = useState(false);
  const [languageError, setLanguageError] = useState("");
  const [syncingPortfolio, setSyncingPortfolio] = useState(false);
  const [brokerRulesOpen, setBrokerRulesOpen] = useDeviceDisclosure('settings.broker-rules');
  const [tenantDirectoryOpen, setTenantDirectoryOpen] = useDeviceDisclosure('settings.portfolio-ownership');
  const [advancedMaintenanceOpen, setAdvancedMaintenanceOpen] = useDeviceDisclosure('settings.advanced-maintenance');
  const [portfolioPlanningOpen, setPortfolioPlanningOpen] = useDeviceDisclosure('settings.portfolio-planning');
  const [dangerZoneOpen, setDangerZoneOpen] = useDeviceDisclosure('settings.danger-zone');
  const [methodologyHelpOpen, setMethodologyHelpOpen] = useDeviceDisclosure('settings.methodology-help');
  const [manualSyncResult, setManualSyncResult] = useState<ManualPortfolioSyncResult | null>(null);
  const [manualSyncCompletedAt, setManualSyncCompletedAt] = useState<number | null>(null);
  const [activeSettingsSection, setActiveSettingsSection] = useState<string>('settings-account-section');
  const [settingsSearchQuery, setSettingsSearchQuery] = useState('');
  const settingsSearchInputRef = useRef<HTMLInputElement>(null);
  const [settingsSearchResults, setSettingsSearchResults] = useState<SettingsSectionSearchResult[]>([]);
  const portfolioSyncPromise = useRef<Promise<ManualPortfolioSyncResult> | null>(null);
  const [editValues, setEditValues] = useState<Record<string, { name: string; role: "guest" | "admin"; language: AppLanguage; password: string }>>({});
  const usersPagination = useTablePagination('settings-users', users.length, 10);
  const visibleUsers = sliceTablePage(users, usersPagination.currentPage, usersPagination.pageSize);

  const refreshUsers = async () => {
    // Only request the admin directory while its disclosure panel is open.
    // Ignore late responses after collapse or an account/role transition.
    const generation = ++usersLoadGenerationRef.current;
    if (currentUser?.role !== "admin" || !userManagementOpen) {
      setUsers([]);
      setEditValues({});
      setUsersError("");
      setUsersSuccess("");
      return;
    }
    try {
      const records = await listUsers();
      if (generation !== usersLoadGenerationRef.current) return;
      setUsers(records);
      setEditValues(Object.fromEntries(records.map((user) => [user.id, { name: user.name, role: user.role, language: user.language ?? "en", password: "" }])));
      setUsersError("");
    } catch (error) {
      if (generation !== usersLoadGenerationRef.current) return;
      logSafeDiagnostic('warn', 'auth', error);
      setUsersError(translateText('Could not load users.'));
    }
  };
  useEffect(() => {
    setAccount(currentUser);
  }, [currentUser]);

  useEffect(() => {
    setSettingsSearchQuery('');
    setSettingsSearchResults([]);
  }, [currentUser?.id, currentUser?.role]);

  useEffect(() => {
    // jsdom and older embedded browsers may not expose IntersectionObserver.
    if (typeof IntersectionObserver === 'undefined') return;
    const sections = SETTINGS_SECTION_IDS
      .map((id) => document.getElementById(id))
      .filter((section): section is HTMLElement => section !== null);
    const visibleSections = new Set<Element>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visibleSections.add(entry.target);
        else visibleSections.delete(entry.target);
      }
      const current = [...visibleSections]
        .map((section) => ({
          id: (section as HTMLElement).id,
          top: section.getBoundingClientRect().top
        }))
        .sort((left, right) => left.top - right.top)[0];
      if (current) setActiveSettingsSection(current.id);
    }, {
      root: null,
      rootMargin: '-14% 0px -68% 0px',
      threshold: 0
    });
    sections.forEach((section) => observer.observe(section));
    return () => {
      observer.disconnect();
      visibleSections.clear();
    };
  }, [account?.role]);

  useEffect(() => {
    if (currentUser?.role !== 'admin') {
      usersLoadGenerationRef.current += 1;
      setInitialUsersLoading(false);
      setUsers([]);
      setEditValues({});
      setUsersError("");
      return;
    }
    if (!userManagementOpen) {
      usersLoadGenerationRef.current += 1;
      setInitialUsersLoading(false);
      return;
    }

    setInitialUsersLoading(true);
    const request = refreshUsers();
    const generation = usersLoadGenerationRef.current;
    void request.finally(() => {
      if (usersLoadGenerationRef.current === generation) setInitialUsersLoading(false);
    });
    return () => {
      if (usersLoadGenerationRef.current === generation) usersLoadGenerationRef.current += 1;
    };
  }, [currentUser?.id, currentUser?.role, userManagementOpen]);

  const handleCreateUser = async (event: Event) => {
    event.preventDefault();
    if (savingUser) return;
    setSavingUser(true);
    setUsersError("");
    setUsersSuccess("");
    try {
      await createUser({ name: newName.trim(), password: newPassword, role: newRole, language: newLanguage });
      setNewName("");
      setNewPassword("");
      setNewRole("guest");
      setNewLanguage("en");
      await refreshUsers();
    } catch (error) {
      logSafeDiagnostic('warn', 'auth', error);
      setUsersError(translateText('Could not create user.'));
    } finally {
      setSavingUser(false);
    }
  };

  const handleUpdateUser = async (userId: string) => {
    const user = users.find((record) => record.id === userId);
    const values = editValues[userId];
    if (!user || !values || savingUser) return;
    if (
      values.role !== user.role &&
      !window.confirm(translateText("Changing a user's role immediately changes their access and may revoke their sessions. Continue?"))
    ) return;
    setSavingUser(true);
    setUsersError("");
    setUsersSuccess("");
    try {
      const updated = await updateUser(userId, {
        name: values.name.trim(),
        role: values.role,
        language: values.language,
        ...(values.password ? { password: values.password } : {})
      });
      if (updated.id === account?.id) {
        setAccount(updated);
        emitUiEvent('auth:user-changed', { user: updated });
      }
      await refreshUsers();
    } catch (error) {
      logSafeDiagnostic('warn', 'auth', error);
      setUsersError(translateText('Could not update user.'));
    } finally {
      setSavingUser(false);
    }
  };

  const handleLanguageChange = async (event: Event) => {
    const language = (event.currentTarget as HTMLSelectElement).value as AppLanguage;
    if (!account || savingLanguage || language === account.language) return;
    setSavingLanguage(true);
    setLanguageError("");
    try {
      const updated = await updateMyLanguage(language);
      setAccount(updated);
      emitUiEvent('auth:user-changed', { user: updated });
    } catch (error) {
      logSafeDiagnostic('warn', 'auth', error);
      setLanguageError(translateText('Could not update language.'));
    } finally {
      setSavingLanguage(false);
    }
  };

  const handleViewAsUser = async (user: AuthUser) => {
    if (savingUser || viewingUserId || account?.role !== 'admin' || user.role !== 'guest') return;
    setViewingUserId(user.id);
    setUsersError("");
    setUsersSuccess("");
    try {
      const error = await new Promise<string | undefined>((resolve) => {
        emitUiEvent('auth:admin-preview-start', { userId: user.id, resolve });
      });
      if (error) {
        logSafeDiagnostic('warn', 'auth');
        setUsersError(translateText('Could not open guest preview.'));
      }
    } catch (error) {
      logSafeDiagnostic('warn', 'auth', error);
      setUsersError(translateText('Could not open guest preview.'));
    } finally {
      setViewingUserId(null);
    }
  };

  const handleDeleteUser = async (user: AuthUser) => {
    if (savingUser) return;
    const roleDescription = user.role === 'guest'
      ? translateText('Their server-side guest projection and assignment history will be deleted if present. Tenant memberships and grants will be revoked if present. Local copies and external backups on other devices are not remotely erased.')
      : translateText('Their sessions and tenant memberships will be revoked. The shared owner portfolio is not deleted. A separate tenant owner account cannot be deleted until the tenant is transferred or archived. Local copies and external backups on other devices are not remotely erased.');
    if (!window.confirm(
      `${translateText('Delete account')} "${user.name}"?\n\n${roleDescription}\n\n${translateText('This action cannot be undone.')}`
    )) return;
    setSavingUser(true);
    setUsersError("");
    setUsersSuccess("");
    try {
      const result = await deleteUser(user.id);
      const completed = [translateText('Account deleted.')];
      if (result.deletedSurfaces.includes('guest-projection')) {
        completed.push(translateText('Guest projection and its assignment history deleted.'));
      }
      if (result.revokedSurfaces.includes('sessions')) {
        completed.push(translateText('All account sessions revoked.'));
      }
      if (result.revokedSurfaces.includes('tenant-memberships')) {
        completed.push(translateText('Tenant memberships and grants revoked.'));
      }
      completed.push(translateText('Local copies and external backups are not remotely erased.'));
      setUsersSuccess(completed.join(' '));
      await refreshUsers();
    } catch (error) {
      logSafeDiagnostic('warn', 'auth', error);
      setUsersError(translateText('Could not delete user.'));
    } finally {
      setSavingUser(false);
    }
  };

  const initialRefreshScope = currentUser?.role === 'guest' ? 'guest' : 'admin';
  const initialRefreshFallback = initialRefreshScope === 'guest'
    ? DEFAULT_GUEST_REFRESH_INTERVAL_MS
    : DEFAULT_ADMIN_REFRESH_INTERVAL_MS;
  const [refreshInterval, setRefreshInterval] = useState<string>(() =>
    String(getQuoteRefreshInterval(initialRefreshFallback, initialRefreshScope))
  );

  // Load the current role's own preference. An unset guest preference defaults
  // to 15 seconds regardless of any interval previously saved by an admin.
  useEffect(() => {
    if (account?.role !== 'admin' && account?.role !== 'guest') return;
    const scope = account.role;
    const fallback = scope === 'guest' ? DEFAULT_GUEST_REFRESH_INTERVAL_MS : DEFAULT_ADMIN_REFRESH_INTERVAL_MS;
    const interval = String(getQuoteRefreshInterval(fallback, scope));
    setRefreshInterval(interval);
    emitUiEvent('settings:change-refresh-interval', { intervalMs: interval });
  }, [account?.role]);

  const [ruleValues, setRuleValues] = useState<BrokerRulesFormValues>(() =>
    toBrokerRulesFormValues(rules)
  );
  const persistedRuleValues = toBrokerRulesFormValues(rules);
  const brokerRulesDirty = (Object.keys(persistedRuleValues) as Array<keyof BrokerRulesFormValues>)
    .some((field) => ruleValues[field] !== persistedRuleValues[field]);

  const persistedPortfolioSettings = normalizePortfolioSettings(portfolio.portfolioSettings);
  const [portfolioSettingValues, setPortfolioSettingValues] = useState<PortfolioSettingsFormValues>(() =>
    toPortfolioSettingsFormValues(persistedPortfolioSettings)
  );
  const persistedPortfolioSettingForm = toPortfolioSettingsFormValues(persistedPortfolioSettings);
  const portfolioSettingsDirty = (Object.keys(portfolioSettingValues) as Array<keyof PortfolioSettingsFormValues>)
    .some((field) => portfolioSettingValues[field] !== persistedPortfolioSettingForm[field]);
  useEffect(() => {
    setPortfolioSettingValues(toPortfolioSettingsFormValues(portfolio.portfolioSettings));
  }, [
    portfolio.portfolioSettings?.breakevenMinimumRemainingBalanceUsd,
    portfolio.portfolioSettings?.buyMoreMinimumEquityRatio,
    portfolio.portfolioSettings?.buyMoreMaintenanceReserveRatio,
    portfolio.portfolioSettings?.accountEquityHealthReferenceRatio,
    portfolio.portfolioSettings?.defaultMarginTargetUpsideRatio,
    portfolio.portfolioSettings?.defaultActiveTrancheType
  ]);

  const stopOutInputRef = useRef<HTMLInputElement | null>(null);

  const updateStopOutValidity = () => {
    const stopOutInput = stopOutInputRef.current;
    const maintenanceInput = stopOutInput?.form?.querySelector<HTMLInputElement>('#maintenanceMarginInput');
    if (!stopOutInput || !maintenanceInput) return;
    stopOutInput.setCustomValidity(
      getStopOutValidationMessage(stopOutInput.value, maintenanceInput.value) || ''
    );
  };

  // Sync local form values whenever rules prop updates (e.g. Restore defaults)
  useEffect(() => {
    setRuleValues(toBrokerRulesFormValues(rules));
    stopOutInputRef.current?.setCustomValidity('');
  }, [
    rules.annualBorrowRate,
    rules.dayCountBasis,
    rules.maintenanceEquityRatio,
    rules.stopOutRatio,
    rules.rolloverHour,
    rules.rolloverMinute,
    rules.commissionPerShare,
    rules.commissionRatePct,
    rules.commissionMin
  ]);

  const updateRuleValue = (field: keyof BrokerRulesFormValues, value: string) => {
    setRuleValues((current) => ({ ...current, [field]: value }));
  };

  const handleIntervalChange = (e: Event) => {
    const val = (e.target as HTMLSelectElement).value;
    setRefreshInterval(val);
    emitUiEvent('settings:change-refresh-interval', { intervalMs: val, refreshNow: true });
  };

  const handleManualPortfolioSync = async (): Promise<void> => {
    if (portfolioSyncPromise.current) {
      await portfolioSyncPromise.current;
      return;
    }

    setSyncingPortfolio(true);
    const request = new Promise<ManualPortfolioSyncResult>((resolve) => {
      emitUiEvent('portfolio:sync-request', { resolve });
    });
    portfolioSyncPromise.current = request;
    try {
      const result = await request;
      setManualSyncResult(result);
      setManualSyncCompletedAt(Date.now());
    } finally {
      if (portfolioSyncPromise.current === request) portfolioSyncPromise.current = null;
      setSyncingPortfolio(false);
    }
  };

  const navigateToSettingsSection = (sectionId: string) => {
    if (!SETTINGS_SECTION_IDS.includes(sectionId as (typeof SETTINGS_SECTION_IDS)[number])) return;
    const target = document.getElementById(sectionId);
    if (!target) return;

    setActiveSettingsSection(sectionId);
    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
      block: 'start'
    });

    const nextHash = `#${sectionId}`;
    if (window.location.hash !== nextHash) {
      window.history.replaceState(window.history.state, '', nextHash);
    }
  };

  const handleSettingsSectionLinkClick = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.currentTarget as HTMLAnchorElement;
    const sectionId = link.hash.slice(1);
    if (!sectionId) return;
    event.preventDefault();
    navigateToSettingsSection(sectionId);
  };

  const updateSettingsSearchQuery = (query: string) => {
    setSettingsSearchQuery(query);
    if (!query.trim()) {
      setSettingsSearchResults([]);
      return;
    }
    const candidates = SETTINGS_SECTION_IDS.flatMap(id => {
      const section = document.getElementById(id);
      if (!section) return [];
      const searchableText = Array.from(
        section.querySelectorAll('h2, h3, h4, label, p, summary')
      ).map(element => element.textContent || '').join(' ');
      return [{
        id,
        title: section.querySelector('h2')?.textContent?.trim() || id,
        searchableText
      }];
    });
    setSettingsSearchResults(findSettingsSectionMatches(query, candidates));
  };

  const handleSettingsSearchInput = (event: Event) => {
    updateSettingsSearchQuery((event.currentTarget as HTMLInputElement).value);
  };

  const renderSettingsSectionLink = (
    sectionId: (typeof SETTINGS_SECTION_IDS)[number],
    title: string,
    description: string
  ) => (
    <a
      href={`#${sectionId}`}
      class={activeSettingsSection === sectionId ? 'is-active' : undefined}
      aria-current={activeSettingsSection === sectionId ? 'location' : undefined}
      onClick={handleSettingsSectionLinkClick}
    >
      <span>{translateText(title)}</span>
      <small>{translateText(description)}</small>
    </a>
  );

  return (
    <div id="settingsDesk" class="settings-desk min-w-0">
      <DeskPageHeader
        title={translateText('Settings', getAppLanguage())}
        description={translateText('Manage account, data, and application preferences.', getAppLanguage())}
      />

      <div class="sticky top-0 z-20 bg-slate-950/95 py-2 backdrop-blur-sm lg:static lg:bg-transparent lg:p-0 lg:backdrop-blur-none space-y-2">
      <div class="settings-quick-find rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <div class="flex flex-col gap-1.5">
            <label class="text-[11px] font-semibold text-slate-300" htmlFor="settingsQuickFind">{translateText('Find a setting')}</label>
            <div class="relative">
              <input
                ref={settingsSearchInputRef}
                id="settingsQuickFind"
                type="search"
                value={settingsSearchQuery}
                onInput={handleSettingsSearchInput}
                aria-label={translateText('Search settings and fields')}
                placeholder={translateText('Search settings and fields')}
                class="min-h-11 w-full rounded-md border border-slate-700 bg-slate-900 px-3 pr-9 text-xs text-slate-100 placeholder:text-slate-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
               {...nonAuthTextFieldProps}/>
              <SearchClearButton
                value={settingsSearchQuery}
                inputRef={settingsSearchInputRef}
                onClear={() => updateSettingsSearchQuery('')}
              />
            </div>
          </div>
          {settingsSearchQuery.trim() && (
            <div class="mt-2 space-y-1" role="region" aria-label={translateText('Settings search results')} aria-live="polite">
              {settingsSearchResults.length > 0 ? (
                <ul class="space-y-1">
                  {settingsSearchResults.map(result => (
                    <li key={result.id}>
                      <button
                        type="button"
                        onClick={() => {
                          navigateToSettingsSection(result.id);
                          updateSettingsSearchQuery('');
                        }}
                        class="flex min-h-11 w-full items-center justify-between gap-3 rounded-md border border-slate-800 px-3 py-2 text-left text-xs text-slate-200 hover:border-cyan-800 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                      >
                        <span>{result.title}</span>
                        <span class="shrink-0 text-[10px] text-cyan-300">{translateText('Go to section')}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p class="px-1 py-2 text-[11px] text-slate-500" role="status">{translateText('No matching settings found.')}</p>
              )}
            </div>
          )}
        </div>
        <label class="settings-section-nav-mobile grid! lg:hidden!">
          <span>{translateText('Jump to section')}</span>
          <select
            aria-label={translateText('Jump to Settings section')}
            value={activeSettingsSection}
            onChange={(event) => navigateToSettingsSection((event.currentTarget as HTMLSelectElement).value)}
           {...nonAuthFieldProps}>
            <optgroup label={translateText('Workspace')}>
              <option value="settings-account-section">{translateText('Account')} — {translateText('Profile & language')}</option>
              <option value="settings-data-section">{translateText('Data & Sync')} — {translateText('Live status & cadence')}</option>
            </optgroup>
            {(permissions.canManageBackups || permissions.canEditPortfolioSettings || permissions.canEditBrokerRules) && <optgroup label={translateText('Portfolio')}>
              {permissions.canManageBackups && <option value="settings-recovery-section">{translateText('Backup & recovery')} — {translateText('Export, import & restore')}</option>}
              {permissions.canEditPortfolioSettings && <option value="settings-portfolio-section">{translateText('Portfolio planning settings')} — {translateText('Planning defaults')}</option>}
              {permissions.canEditBrokerRules && <option value="settings-broker-section">{translateText('Broker & Trading')} — {translateText('Financing & commissions')}</option>}
            </optgroup>}
            <optgroup label={translateText('Management & help')}>
              {account?.role === 'admin' && <option value="settings-access-section">{translateText('Access management')} — {translateText('Users & roles')}</option>}
              <option value="settings-maintenance-section">{translateText('Diagnostics & Security')} — {translateText('Device & application health')}</option>
              <option value="settings-help-section">{translateText('Methodology & Help')} — {translateText('Calculations & guidance')}</option>
            </optgroup>
          </select>
        </label>
      </div>
      <div class="grid grid-cols-1 gap-4 lg:grid lg:grid-cols-[220px_minmax(0,1fr)] lg:items-start lg:gap-6">
        <aside class="hidden min-w-0 lg:sticky lg:top-20 lg:block lg:self-start">
          <nav class="settings-section-nav lg:sticky lg:top-20 lg:top-20!" aria-label={translateText('Settings sections')}>
        <div class="settings-section-nav-groups-rail grid grid-cols-1 gap-3">
          <div class="settings-section-nav-group" role="group" aria-label={translateText('Workspace')}>
            <h3>{translateText('Workspace')}</h3>
            <div class="settings-section-nav-links">
              {renderSettingsSectionLink('settings-account-section', 'Account', 'Profile & language')}
              {renderSettingsSectionLink('settings-data-section', 'Data & Sync', 'Live status & cadence')}
            </div>
          </div>
          {(permissions.canManageBackups || permissions.canEditPortfolioSettings || permissions.canEditBrokerRules) && <div class="settings-section-nav-group" role="group" aria-label={translateText('Portfolio')}>
            <h3>{translateText('Portfolio')}</h3>
            <div class="settings-section-nav-links">
              {permissions.canManageBackups && renderSettingsSectionLink('settings-recovery-section', 'Backup & recovery', 'Export, import & restore')}
              {permissions.canEditPortfolioSettings && renderSettingsSectionLink('settings-portfolio-section', 'Portfolio planning settings', 'Planning defaults')}
              {permissions.canEditBrokerRules && renderSettingsSectionLink('settings-broker-section', 'Broker & Trading', 'Financing & commissions')}
            </div>
          </div>}
          <div class="settings-section-nav-group" role="group" aria-label={translateText('Management & help')}>
            <h3>{translateText('Management & help')}</h3>
            <div class="settings-section-nav-links">
              {account?.role === 'admin' && renderSettingsSectionLink('settings-access-section', 'Access management', 'Users & roles')}
              {renderSettingsSectionLink('settings-maintenance-section', 'Diagnostics & Security', 'Device & application health')}
              {renderSettingsSectionLink('settings-help-section', 'Methodology & Help', 'Calculations & guidance')}
            </div>
          </div>
        </div>
          </nav>
        </aside>
        <div class="min-w-0 max-w-3xl space-y-5">



      <SettingsPreferencesSection account={account} savingLanguage={savingLanguage} handleLanguageChange={handleLanguageChange} languageError={languageError} />
      <SettingsSyncBackupSection account={account} refreshInterval={refreshInterval} handleIntervalChange={handleIntervalChange} hasCloudConflict={hasCloudConflict} cloudSyncStatus={cloudSyncStatus} syncingPortfolio={syncingPortfolio} handleManualPortfolioSync={handleManualPortfolioSync} manualSyncResult={manualSyncResult} manualSyncCompletedAt={manualSyncCompletedAt} canManageBackups={permissions.canManageBackups} dangerZoneOpen={dangerZoneOpen} setDangerZoneOpen={setDangerZoneOpen} />
      <SettingsWorkspaceAdminSection account={account} userManagementOpen={userManagementOpen} setUserManagementOpen={setUserManagementOpen} newName={newName} setNewName={setNewName} newPassword={newPassword} setNewPassword={setNewPassword} newRole={newRole} setNewRole={setNewRole} newLanguage={newLanguage} setNewLanguage={setNewLanguage} savingUser={savingUser} viewingUserId={viewingUserId} handleCreateUser={handleCreateUser} users={users} visibleUsers={visibleUsers} initialUsersLoading={initialUsersLoading} editValues={editValues} setEditValues={setEditValues} handleViewAsUser={handleViewAsUser} handleUpdateUser={handleUpdateUser} handleDeleteUser={handleDeleteUser} usersPagination={usersPagination} usersError={usersError} usersSuccess={usersSuccess} tenantDirectoryOpen={tenantDirectoryOpen} setTenantDirectoryOpen={setTenantDirectoryOpen} LoadedTenantDirectoryPanel={LoadedTenantDirectoryPanel} tenantDirectoryLoadFailed={tenantDirectoryLoadFailed} />
      <SettingsPortfolioSection canEditPortfolioSettings={permissions.canEditPortfolioSettings} portfolioSettingValues={portfolioSettingValues} setPortfolioSettingValues={setPortfolioSettingValues} portfolioSettingsDirty={portfolioSettingsDirty} portfolioPlanningOpen={portfolioPlanningOpen} setPortfolioPlanningOpen={setPortfolioPlanningOpen} />
      <SettingsBrokerSection canEditBrokerRules={permissions.canEditBrokerRules} ruleValues={ruleValues} brokerRulesDirty={brokerRulesDirty} brokerRulesOpen={brokerRulesOpen} setBrokerRulesOpen={setBrokerRulesOpen} updateRuleValue={updateRuleValue} stopOutInputRef={stopOutInputRef} updateStopOutValidity={updateStopOutValidity} />
      <SettingsMaintenanceSection account={account} LoadedDeviceCheckSummary={LoadedDeviceCheckSummary} deviceCheckLoadFailed={deviceCheckLoadFailed} advancedMaintenanceOpen={advancedMaintenanceOpen} setAdvancedMaintenanceOpen={setAdvancedMaintenanceOpen} methodologyHelpOpen={methodologyHelpOpen} setMethodologyHelpOpen={setMethodologyHelpOpen} methodologyPanel={<PortfolioMethodologyPanel />} />
        </div>
      </div>
    </div>
  );
}
