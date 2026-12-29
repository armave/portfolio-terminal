import { readStylesheet } from '../ui/stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findSettingsSectionMatches, readBrokerRulesFormValues, toBrokerRulesFormValues } from './SettingsDesk';

function readSettingsSource(): string {
  return [
    './SettingsDesk.tsx',
    './useSettingsUserManagement.ts',
    './SettingsPreferencesSection.tsx',
    './SettingsSyncBackupSection.tsx',
    './SettingsWorkspaceAdminSection.tsx',
    './SettingsPortfolioSection.tsx',
    './SettingsBrokerSection.tsx',
    './SettingsMaintenanceSection.tsx',
    './settingsPresentation.ts',
    './useSettingsFinancialForms.ts',
  ].map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n');
}

describe('toBrokerRulesFormValues', () => {
  it('formats persisted broker rules once for controlled form inputs', () => {
    expect(toBrokerRulesFormValues({
      broker: 'Freedom Broker Armenia (Tradernet)',
      annualBorrowRate: 0.1575, dayCountBasis: 360, rolloverHour: 4, rolloverMinute: 5,
      rolloverTimeZone: 'Asia/Yerevan', maintenanceEquityRatio: 0.125, stopOutRatio: 0.03,
      commissionPerShare: 0.015, commissionRatePct: 0.0015, commissionMin: 1.2
    })).toEqual({
      annualRate: '15.75',
      dayCountBasis: '360',
      maintenanceMargin: '12.50',
      stopOutRatio: '3.00',
      rolloverTime: '04:05',
      commPerShare: '0.015',
      commVolumePct: '0.15',
      minCommOrder: '1.20'
    });
  });
});

describe('expandable user management and guest preview actions', () => {
  it('keeps user management collapsed by default and provides guest-only preview actions', () => {
    const source = readSettingsSource();

    expect(source).toContain('id="settingsUserManagement"');
    expect(source).toContain('open={userManagementOpen}');
    expect(source).toContain("onToggle={(event) => setUserManagementOpen");
    expect(source).toContain('if (currentUser?.role !== "admin" || !userManagementOpenRef.current)');
    expect(source).toContain('applicationRuntime.auth.startGuestPreview(user.id)');
    expect(source).toContain("user.role === 'guest'");
    expect(source).toContain("translateText('View as')");
    expect(source).toContain("translateText('Shared workspace')");
    expect(source).toContain("!account?.isImpersonating &&");
  });
});

describe('Settings access management controller extraction', () => {
  it('keeps user-directory loading scoped to expanded administrator management with stale-response guards', () => {
    const source = readSettingsSource();
    expect(source).toContain('useSettingsUserManagement({');
    expect(source).toContain('if (currentUser?.role !== "admin" || !userManagementOpenRef.current)');
    expect(source).toContain('if (generation !== usersLoadGenerationRef.current) return;');
    expect(source).toContain('usersLoadGenerationRef.current += 1;');
    expect(source).toContain("await deleteUser(user.id)");
    expect(source).toContain('operationGenerationRef.current');
    expect(source).toContain('operationGeneration !== operationGenerationRef.current');
    expect(source).toContain('currentUser?.id, currentUser?.role');
    expect(source).toContain('usersScopeKey === currentUserScopeKey ? users : []');
    expect(source).toContain('users: scopedUsers');
    expect(source).toContain('!userManagementOpenRef.current');
    expect(source).toContain('const user = scopedUsers.find');
  });
});

describe('automatic update settings', () => {
  it('documents role-specific refresh cadence and immediate resume behavior', () => {
    const source = readSettingsSource();

    expect(source).toContain('DEFAULT_GUEST_REFRESH_INTERVAL_MS');
    expect(source).toContain('DEFAULT_ADMIN_REFRESH_INTERVAL_MS');
    expect(source).toContain('changeRefreshInterval(val, true)');
    expect(source).toContain('Assigned-stock quotes follow the selected interval. Your assigned holdings and LOTS history refresh independently every 60 seconds. Returning to the app triggers a fresh role-scoped refresh.');
    expect(source).toContain('Market quotes and administrator workspace checkpoints follow the selected interval.');
    expect(source).toContain('Automatic refresh interval');
    expect(source).toContain('md:justify-start justify-center');
    expect(source).not.toContain('md:justify-left');
    expect(source).not.toContain('<option value="0">');
    expect(source).not.toContain('Automatic updates are paused. Manual Sync remains available.');
    expect(source).toContain('<option value="15000">');
    expect(source).toContain('<option value="30000">');
    expect(source).toContain('<option value="60000">');
  });
});

describe('manual sync in Settings', () => {
  it('exposes the same full role-specific manual sync action to admins and guests', () => {
    const source = readSettingsSource();
    expect(source).toContain("account?.role === \"admin\" || account?.role === \"guest\"");
    expect(source).toContain('applicationRuntime.sync.requestManualSync()');
    expect(source).toContain("translateText('Sync portfolio')");
    expect(source).toContain("translateText('Syncing…')");
  });
});

describe('Settings account error redaction', () => {
  it('never copies remote exception messages into account-management UI errors', () => {
    const source = readSettingsSource();

    expect(source).not.toContain('error.message');
    expect(source).not.toContain('translateText(error.message)');
    expect(source).toContain("logSafeDiagnostic('warn', 'auth', error)");
    for (const message of [
      'Could not load users.',
      'Could not create user.',
      'Could not update user.',
      'Could not open guest preview.',
      'Could not delete user.'
    ]) {
      expect(source).toContain(`setUsersError(translateText('${message}'))`);
    }
    expect(source).toContain("setLanguageError(translateText('Could not update language.'))");
  });
});

describe('TradeNet Settings surface', () => {
  it('does not expose raw OPQ payload or unverified trading-limit diagnostic probes', () => {
    const source = readSettingsSource();
    expect(source).not.toContain('tradeNetOpqTitle');
    expect(source).not.toContain('Unmapped provider payload (diagnostic)');
    expect(source).not.toContain('fetchFreedomTradeNetOpq');
    expect(source).not.toContain('Trading limits schema probe');
    expect(source).not.toContain('fetchFreedomTradeNetTradingLimitsProbe');
  });
});

describe('PWA update status placement', () => {
  it('shows app update checks and waiting status in Settings diagnostics', () => {
    const settingsSource = readSettingsSource();
    expect(settingsSource).toContain("import { PwaUpdateStatus } from './PwaUpdateStatus';");
    expect(settingsSource).toContain('<PwaUpdateStatus />');
    expect(settingsSource.indexOf('<PwaUpdateStatus />')).toBeLessThan(
      settingsSource.indexOf('<LoadedDeviceCheckSummary storageScope={getActivePortfolioStorageScope()} getActiveStorageScope={getActivePortfolioStorageScope} />')
    );
    expect(settingsSource).toContain("void import('./DeviceCheckSummary')");
  });
});

describe('Device Check placement', () => {
  it('places device diagnostics in Settings instead of the Cash & Non-Margin Holdings desk', () => {
    const settingsSource = readSettingsSource();
    const cashSource = readFileSync(new URL('./CashCushionDesk.tsx', import.meta.url), 'utf8');

    expect(settingsSource).not.toContain("import { DeviceCheckSummary } from './DeviceCheckSummary';");
    expect(settingsSource).toContain("void import('./DeviceCheckSummary')");
    expect(settingsSource).toContain('<LoadedDeviceCheckSummary storageScope={getActivePortfolioStorageScope()} getActiveStorageScope={getActivePortfolioStorageScope} />');
    expect(settingsSource).toContain("useState<typeof import('./DeviceCheckSummary') | null>(null)");
    expect(cashSource).not.toContain('AccountIntegrityCenter');
    expect(cashSource).not.toContain('BrokerReconciliationPanel');
  });
});


describe('multi-portfolio ownership Settings surface', () => {
  it('loads the tenant directory lazily in Settings and keeps financial tenancy disabled', () => {
    const settingsSource = readSettingsSource();
    const componentSource = readFileSync(new URL('./TenantDirectoryPanel.tsx', import.meta.url), 'utf8');

    expect(settingsSource).toContain("void import('./TenantDirectoryPanel')");
    expect(settingsSource).toContain("if (currentUser?.role !== 'admin')");
    expect(settingsSource).toContain('}, [currentUser?.id, currentUser?.role]);');
    expect(settingsSource).toContain("tenantDirectoryOpen && (LoadedTenantDirectoryPanel");
    expect(settingsSource).toContain("onToggle={(event) => setTenantDirectoryOpen");
    expect(settingsSource).toContain("useState<typeof import('./TenantDirectoryPanel') | null>(null)");
    expect(settingsSource).toContain('const LoadedTenantDirectoryPanel = tenantDirectoryModule?.TenantDirectoryPanel;');
    expect(settingsSource).toContain('<LoadedTenantDirectoryPanel currentUser={account} />');
    expect(componentSource).toContain("directory.financialDataEnabled === false");
    expect(componentSource).toContain('Directory only — financial storage is not enabled for newly created tenants.');
    expect(componentSource).toContain('Guests receive projection-only access.');
  });
});





describe('portfolio planning settings', () => {
  it('exposes app-side planning guardrails only through the admin capability and saves through a guarded runtime event', () => {
    const source = readSettingsSource();
    const appSource = readFileSync(new URL('../bootstrap/portfolioApplicationRuntime.ts', import.meta.url), 'utf8');
    expect(source).toContain('permissions.canEditPortfolioSettings');
    expect(source).toContain('settings-portfolio-section');
    expect(source).toContain('Minimum post-sale account balance (USD)');
    expect(source).toContain('Buy More minimum equity (%)');
    expect(source).toContain('Buy More maintenance reserve (percentage points)');
    expect(source).toContain('Default funding for new broker positions');
    expect(source).toContain('applicationRuntime.sync.savePortfolioSettings(');
    expect(appSource).toContain("requireAdmin('change portfolio planning settings')");
    expect(appSource).toContain("requireAdmin('reset portfolio planning settings')");
  });
});

describe('Settings financial form controller', () => {
  it('keeps broker-rule and portfolio-planning drafts derived from their canonical persisted settings', () => {
    const source = readSettingsSource();
    expect(source).toContain('useSettingsFinancialForms({');
    expect(source).toContain('rules,');
    expect(source).toContain('portfolioSettings: portfolio.portfolioSettings');
    expect(source).toContain('toBrokerRulesFormValues(rules)');
    expect(source).toContain('toPortfolioSettingsFormValues(portfolioSettings)');
    expect(source).toContain('setRuleValues(toBrokerRulesFormValues(rules))');
    expect(source).toContain('setPortfolioSettingValues(toPortfolioSettingsFormValues(portfolioSettings))');
    expect(source).toContain('stopOutInputRef.current?.setCustomValidity(\'\')');
    expect(source).toContain('setPortfolioSettingValues(persistedPortfolioSettingForm)');
    expect(source).toContain('setRuleValues(toBrokerRulesFormValues(rules))');
  });

  it('leaves save/reset authority in the existing Settings sections and admin runtime handlers', () => {
    const source = readSettingsSource();
    const appSource = readFileSync(new URL('../bootstrap/portfolioApplicationRuntime.ts', import.meta.url), 'utf8');
    expect(source).toContain('applicationRuntime.sync.savePortfolioSettings(');
    expect(source).toContain('applicationRuntime.sync.saveBrokerRules(');
    expect(appSource).toContain("requireAdmin('change broker rules')");
    expect(appSource).toContain("requireAdmin('reset broker rules')");
    expect(appSource).toContain("requireAdmin('change portfolio planning settings')");
    expect(appSource).toContain("requireAdmin('reset portfolio planning settings')");
  });
});

describe('broker rules disclosure state', () => {
  it('synchronizes native details toggles with Preact state across controlled form rerenders', () => {
    const source = readSettingsSource();
    expect(source).toContain("const [brokerRulesOpen, setBrokerRulesOpen] = useDeviceDisclosure('settings.broker-rules');");
    expect(source).toContain('open={brokerRulesOpen}');
    expect(source).toContain('onToggle={(event) => setBrokerRulesOpen((event.currentTarget as HTMLDetailsElement).open)}');
    expect(source).toContain("stopOutInput?.form?.querySelector<HTMLInputElement>('#maintenanceMarginInput')");
    expect(source).toContain('getStopOutValidationMessage(stopOutInput.value, maintenanceInput.value)');
    expect(source).toContain('stopOutInput.setCustomValidity(');
    expect(source).toContain('value={ruleValues.annualRate}');
    expect(source).toContain('brokerRulesDirty');
    expect(source).toContain('All broker assumptions saved.');
    expect(source).toContain('Rollover time (Asia/Yerevan)');
  });
});

describe('broker rules stop-out validation wiring', () => {
  it('updates custom validity as maintenance or stop-out values change', () => {
    const source = readSettingsSource();
    expect(source).toContain('getStopOutValidationMessage(stopOutInput.value, maintenanceInput.value)');
    expect(source).toContain('updateStopOutValidity();');
    expect(source).toContain('updateStopOutValidity();');
    expect(source).toContain('if (!form.reportValidity()) return;');
  });
});

describe('readBrokerRulesFormValues', () => {
  it('uses the current submitted controls rather than a stale controlled-state snapshot', () => {
    const values: Record<string, string> = {
      '#annualMarginRateInput': '18',
      '#interestDayCountInput': '365',
      '#maintenanceMarginInput': '12.5',
      '#stopOutRatioInput': '3',
      '#rolloverTimeInput': '04:00',
      '#commissionPerShareInput': '0.02',
      '#commissionVolumeInput': '0.15',
      '#minimumCommissionInput': '1.5'
    };
    const form = {
      querySelector: (selector: string) => values[selector] === undefined ? null : { value: values[selector] }
    } as unknown as HTMLFormElement;

    expect(readBrokerRulesFormValues(form, {
      annualRate: '15', dayCountBasis: '360', maintenanceMargin: '10', stopOutRatio: '5',
      rolloverTime: '03:00', commPerShare: '0.01', commVolumePct: '0.1', minCommOrder: '1'
    })).toEqual({
      annualRate: '18', dayCountBasis: '365', maintenanceMargin: '12.5', stopOutRatio: '3',
      rolloverTime: '04:00', commPerShare: '0.02', commVolumePct: '0.15', minCommOrder: '1.5'
    });
  });

  it('falls back to the current state only for missing controls', () => {
    const form = { querySelector: () => null } as unknown as HTMLFormElement;
    const fallback = {
      annualRate: '15', dayCountBasis: '360', maintenanceMargin: '10', stopOutRatio: '5',
      rolloverTime: '03:00', commPerShare: '0.01', commVolumePct: '0.1', minCommOrder: '1'
    };
    expect(readBrokerRulesFormValues(form, fallback)).toEqual(fallback);
  });
});

describe('Margin Intelligence encryption migration controls', () => {
  it('exposes the inventory and migration tool only to administrators', () => {
    const source = readSettingsSource();
    const panel = readFileSync(new URL('./MarginDigestSecurityPanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain("advancedMaintenanceOpen && <MarginDigestSecurityPanel currentUserId={account.id} />");
    expect(source).toContain("onToggle={(event) => setAdvancedMaintenanceOpen");
    expect(panel).toContain('fetchMarginDigestMigrationInventory');
    expect(panel).toContain('const MIGRATION_BATCH_SIZE = 25;');
    expect(panel).toContain('migrateMarginDigestBatch({ cursor, limit: MIGRATION_BATCH_SIZE })');
    expect(panel).toContain('inventory.plaintextRecords === 0');
    expect(panel).toContain("}, [currentUserId]);");
    expect(panel).toContain("setInventory(null);");
    expect(panel).toContain("setMigrationCursor(null);");
    expect(panel).toContain("if (!isCurrentSession()) return;");
    expect(panel).not.toContain("void refresh();");
    expect(panel).toContain('This report does not prove that every active client has stopped sending legacy writes.');
  });
});


describe('guest Settings layout', () => {
  it('uses a single full-width action column for guests instead of leaving an empty second column', () => {
    const source = readSettingsSource();
    const styles = readStylesheet();
    expect(source).toContain("account?.role === 'guest' ? 'settings-account-actions--guest' : ''");
    expect(styles).toContain('.settings-desk .settings-account-actions--guest');
    expect(styles).toContain('grid-template-columns: minmax(0, 1fr);');
  });

  it('does not mount or load portfolio ownership for guests', () => {
    const source = readSettingsSource();
    expect(source).toContain("if (currentUser?.role !== 'admin')");
    expect(source).toContain("tenantDirectoryOpen && (LoadedTenantDirectoryPanel");
  });
});


describe('Settings Quick Find', () => {
  it('matches rendered setting labels case-insensitively and ignores whitespace differences', () => {
    const candidates = [
      {
        id: 'settings-broker-section' as const,
        title: 'Broker & Trading Model',
        searchableText: 'Annual margin rate\nMaintenance equity threshold\nCommission minimum',
        searchableItems: ['Annual margin rate', 'Maintenance equity threshold', 'Commission minimum']
      },
      {
        id: 'settings-account-section' as const,
        title: 'Account & Preferences',
        searchableText: 'Account language Profile',
        searchableItems: ['Account language', 'Profile']
      }
    ];

    expect(findSettingsSectionMatches('  COMMISSION   minimum ', candidates)).toEqual([
      { id: 'settings-broker-section', title: 'Broker & Trading Model', match: 'Commission minimum' }
    ]);
    expect(findSettingsSectionMatches('   ', candidates)).toEqual([]);
  });

  it('only searches sections supplied by the current role-visible Settings document', () => {
    const guestSections = [
      {
        id: 'settings-account-section' as const,
        title: 'Account & Preferences',
        searchableText: 'Account language',
        searchableItems: ['Account language']
      },
      {
        id: 'settings-data-section' as const,
        title: 'Data & synchronization',
        searchableText: 'Refresh interval cloud status',
        searchableItems: ['Refresh interval', 'Cloud status']
      }
    ];

    expect(findSettingsSectionMatches('users and roles', guestSections)).toEqual([]);
    expect(findSettingsSectionMatches('language', guestSections)).toEqual([
      { id: 'settings-account-section', title: 'Account & Preferences', match: 'Account language' }
    ]);
  });

  it('shows the matching field explanation without exposing field values or role-hidden sections', () => {
    const source = readSettingsSource();
    expect(source).toContain('searchableItems');
    expect(source).toContain('{result.match}');
    expect(source).toContain('section.querySelectorAll(\'h2, h3, h4, label, p, summary\')');
    expect(source).not.toContain('input.value');
  });

  it('keeps Quick Find and the mobile jump picker in a sticky utility bar separate from the desktop rail', () => {
    const source = readSettingsSource();
    const utilityBar = source.indexOf('class="sticky top-0 z-20 space-y-1.5 bg-slate-950/95 py-1 backdrop-blur-sm lg:static lg:space-y-2 lg:bg-transparent lg:p-0 lg:backdrop-blur-none');
    const quickFind = source.indexOf('class="settings-quick-find');
    const mobileJump = source.indexOf('class="settings-section-nav-mobile grid! lg:hidden!"');
    const desktopRail = source.indexOf('<nav class="settings-section-nav');
    expect(utilityBar).toBeGreaterThanOrEqual(0);
    expect(quickFind).toBeGreaterThan(utilityBar);
    expect(mobileJump).toBeGreaterThan(quickFind);
    expect(desktopRail).toBeGreaterThan(mobileJump);
  });

  it('provides an accessible Quick Find control above the existing grouped navigation', () => {
    const source = readSettingsSource();
    expect(source).toContain('id="settingsQuickFind"');
    expect(source).toContain("translateText('Search settings and fields')");
    expect(source).toContain("section.querySelectorAll('h2, h3, h4, label, p, summary')");
    expect(source).toContain('findSettingsSectionMatches(query, candidates)');
    expect(source).toContain('navigateToSettingsSection(result.id)');
    expect(source).toContain("currentUser?.id, currentUser?.role");
    expect(source).toContain('settings-section-nav-groups');
  });
});

describe('Settings save and cancel presentation', () => {
  it('provides explicit cancel actions that restore persisted drafts without changing save ownership', () => {
    const source = readSettingsSource();
    expect(source).toContain('onCancelChanges={cancelPortfolioSettingChanges}');
    expect(source).toContain('onCancelChanges={cancelBrokerRuleChanges}');
    expect(source).toContain('setPortfolioSettingValues(persistedPortfolioSettingForm)');
    expect(source).toContain('setRuleValues(toBrokerRulesFormValues(rules))');
    expect(source).toContain('applicationRuntime.sync.savePortfolioSettings(');
    expect(source).toContain('applicationRuntime.sync.saveBrokerRules(');
    expect(source).toContain("translateText('Cancel changes')");
  });
});

describe('Settings section navigation layout', () => {
  it('keeps each section label informative with a compact supporting description', () => {
    const source = readSettingsSource();
    expect(source).toContain('<nav class="settings-section-nav');
    for (const label of [
      'Profile & language',
      'Live status & cadence',
      'Users & roles',
      'Planning defaults',
      'Financing & commissions',
      'Device & application health',
      'Calculations & guidance'
    ]) {
      expect(source).toContain(label);
    }
    expect(source).toContain('<small>{translateText(');
  });

  it('uses grouped desktop navigation and a compact native section picker on mobile', () => {
    const source = readSettingsSource();
    const styles = readStylesheet();
    expect(source).toContain('settings-section-nav-groups');
    expect(source).toContain('settings-section-nav-mobile');
    expect(source).toContain('<optgroup label={translateText(\'Workspace\')}>');
    expect(source).toContain('<optgroup label={translateText(\'Portfolio\')}>');
    expect(source).toContain('<optgroup label={translateText(\'Management & help\')}>');
    expect(styles).toContain('.settings-desk .settings-section-nav-group');
    expect(styles).toContain('.settings-desk .settings-section-nav-mobile select');
    expect(styles).toContain('grid-template-columns: repeat(3, minmax(0, 1fr));');
    expect(styles).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));');
  });

  it('smooth-scrolls to selected sections while respecting reduced-motion preferences', () => {
    const source = readSettingsSource();
    expect(source).toContain("window.matchMedia('(prefers-reduced-motion: reduce)').matches");
    expect(source).toContain("behavior: prefersReducedMotion ? 'auto' : 'smooth'");
    expect(source).toContain("block: 'start'");
    expect(source).toContain("window.history.replaceState(window.history.state, '', nextHash);");
    expect(source).toContain('target.scrollIntoView({');
  });

  it('adds consistent inner padding and sticky-nav-aware anchor spacing to Settings sections', () => {
    const styles = readStylesheet();
    const settingsStyles = styles.slice(styles.lastIndexOf('/* Settings navigation, section spacing, and compact mobile section picker. */'));
    expect(settingsStyles).toContain('padding: clamp(0.9rem, 1.35vw, 1.25rem);');
    expect(settingsStyles).toContain('scroll-margin-top: 14rem;');
    expect(settingsStyles).toContain('padding: 0.8rem;');
    expect(settingsStyles).toContain('scroll-margin-top: 6.5rem;');
    expect(settingsStyles).toContain('grid-template-columns: repeat(3, minmax(0, 1fr));');
  });
});

describe('Settings information architecture', () => {
  it('provides role-aware section navigation and separates high-risk maintenance', () => {
    const source = readSettingsSource();
    for (const section of [
      'settings-account-section',
      'settings-data-section',
      'settings-recovery-section',
      'settings-access-section',
      'settings-portfolio-section',
      'settings-broker-section',
      'settings-maintenance-section',
      'settings-help-section'
    ]) {
      expect(source).toContain(section);
    }
    expect(source).toContain("translateText('Sync portfolio now')");
    expect(source).toContain("account?.role === 'guest' ? 'Last successful assigned-data refresh' : 'Last successful cloud sync'");
    expect(source).toContain("'Assigned data refresh confirmed'");
    expect(source).toContain("'Last successful assigned-data refresh'");
    expect(source).toContain("account?.role === 'guest' ? 'Assigned portfolio refresh status' : 'Cloud workspace status'");
  });
});


describe('cloud conflict recovery in Settings', () => {
  it('shows administrator recovery actions and blocks ordinary stale sync', () => {
    const source = readSettingsSource();
    expect(source).toContain("const hasCloudConflict = account?.role === 'admin' && cloudSyncStatus.status === 'conflict';");
    expect(source).toContain('settingsCloudConflictRecovery');
    expect(source).toContain('applicationRuntime.sync.exportBackup()');
    expect(source).toContain("applicationRuntime.sync.syncCloudState('pull', { replaceLocalState: true })");
    expect(source).toContain("disabled={syncingPortfolio || hasCloudConflict}");
    expect(source).toContain("translateText('Export portfolio backup as JSON')");
    expect(source).toContain("translateText('Replace local portfolio from cloud')");
    expect(source).toContain("The shared portfolio has a newer revision.");
    expect(source).toContain('No financial changes are merged automatically.');
  });
});


describe('Settings synchronization and recovery experience', () => {
  const source = readSettingsSource();
  it('describes quote and supplemental refresh cadences separately for each role', () => {
    expect(source).toContain('Market quotes & workspace checkpoints');
    expect(source).toContain('Broker fallback & closed history');
    expect(source).toContain('Assigned holdings & LOTS history');
    expect(source).toContain('Fixed 60-second cadence');
    expect(source).toContain('Event-driven when healthy');
    expect(source).not.toContain('Quotes, portfolio cloud state, broker recovery data, trades, orders, cashflows and Closed History refresh on the selected interval.');
  });
  it('shows manual-sync source results without presenting them as live connection telemetry', () => {
    expect(source).toContain('getManualSyncSourceResults(manualSyncResult)');
    expect(source).toContain('Manual sync reports the result of that request only; it is not a live connection monitor.');
    expect(source).toContain('settings-manual-sync-results');
    expect(source).toContain("role={manualSyncResult.success ? 'status' : 'alert'}");
    expect(source).toContain("One or more requested sources could not be confirmed in this run.");
  });
  it('keeps cloud replacement in recovery and reset isolated in the collapsed danger zone', () => {
    expect(source).toContain('settings-recovery-section');
    expect(source).toContain('settings-danger-zone');
    expect(source).toContain('settings-cloud-recovery-panel');
    expect(source).toContain("applicationRuntime.sync.syncCloudState('pull', { replaceLocalState: true })");
    expect(source).toContain('applicationRuntime.sync.resetWorkspace()');
    expect(source).not.toContain("translateText('Pull cloud')");
    expect(source).toContain("translateText('Replace local portfolio from cloud')");
    expect(source).toContain('disabled={syncingPortfolio || hasCloudConflict}');
  });
  it('keeps Settings navigation active-state aware and section visibility role-scoped', () => {
    expect(source).toContain('new IntersectionObserver');
    expect(source).toContain('aria-current={activeSettingsSection');
    expect(source).toContain("permissions.canManageBackups && renderSettingsSectionLink('settings-recovery-section'");
    expect(source).toContain("account?.role === 'admin' && renderSettingsSectionLink('settings-access-section'");
  });
  it('requires explicit confirmation before changing an existing account role and indicates unsaved rows', () => {
    expect(source).toContain("Changing a user's role immediately changes their access and may revoke their sessions. Continue?");
    expect(source).toContain('isUserEditDirty(user, editValues[user.id])');
    expect(source).toContain('settings-user-dirty');
  });
  it('requires an account-scoped deletion confirmation and reports the server-confirmed cleanup scope', () => {
    expect(source).toContain('Their server-side guest projection and assignment history will be deleted if present.');
    expect(source).toContain('Their sessions and tenant memberships will be revoked.');
    expect(source).toContain('A separate tenant owner account cannot be deleted until the tenant is transferred or archived.');
    expect(source).toContain('Local copies and external backups on other devices are not remotely erased.');
    expect(source).toContain('result.deletedSurfaces.includes');
    expect(source).toContain('result.revokedSurfaces.includes');
    expect(source).toContain('role="status"');
    expect(source).toContain('This action cannot be undone.');
  });
  it('groups portfolio and broker assumptions without changing persisted field identifiers', () => {
    expect(source).toContain('Portfolio risk guardrails');
    expect(source).toContain('New-position defaults');
    expect(source).toContain('Broker financing & rollover');
    expect(source).toContain('Margin risk thresholds');
    expect(source).toContain('Trading commissions');
    expect(source).toContain('id="maintenanceMarginInput"');
    expect(source).toContain('id="stopOutRatioInput"');
    expect(source).toContain('id="annualMarginRateInput"');
  });
});


describe('Settings semantic markup', () => {
  it('does not nest paragraph elements in Settings content', () => {
    const source = readSettingsSource();
    expect(source).not.toMatch(/<p\b[^>]*>(?:(?!<\/p\s*>)[\s\S])*?<p\b/);
  });
});


describe('device-persisted Settings disclosures', () => {
  it('makes Portfolio planning and Backup & recovery collapsible with device-local state', () => {
    const source = readSettingsSource();
    expect(source).toContain("useDeviceDisclosure('settings.portfolio-planning')");
    expect(source).toContain('open={portfolioPlanningOpen}');
    expect(source).toContain("useDeviceDisclosure('settings.backup-recovery')");
    expect(source).toContain('backupRecoveryOpen={backupRecoveryOpen}');
    expect(source).toContain('setBackupRecoveryOpen={setBackupRecoveryOpen}');
    expect(source).toContain('open={backupRecoveryOpen}');
    expect(source).toContain('class="settings-backup-disclosure grid min-w-0 gap-3"');
    expect(source).toContain("translateText('Planning controls')");
    expect(source).toContain("useDeviceDisclosure('settings.user-management')");
    expect(source).toContain("useDeviceDisclosure('settings.broker-rules')");
    expect(source).toContain("useDeviceDisclosure('settings.advanced-maintenance')");
    expect(source).toContain("useDeviceDisclosure('settings.danger-zone')");
    expect(source).toContain("useDeviceDisclosure('settings.methodology-help')");
  });
});

describe('Settings responsive workspace and destructive-action framing', () => {
  const source = readSettingsSource();

  it('keeps section IDs while placing a sticky desktop rail beside a constrained content column', () => {
    expect(source).toContain('lg:grid-cols-[220px_minmax(0,1fr)]');
    expect(source).toContain('lg:items-start lg:gap-6');
    expect(source).toContain('lg:sticky lg:top-20');
    expect(source).toContain('max-w-3xl space-y-5');
    expect(source).toContain('id="settingsDesk"');
    expect(source).toContain('id="settingsQuickFind"');
    for (const sectionId of [
      'settings-account-section',
      'settings-data-section',
      'settings-recovery-section',
      'settings-access-section',
      'settings-portfolio-section',
      'settings-broker-section',
      'settings-maintenance-section',
      'settings-help-section'
    ]) {
      expect(source).toContain(`id="${sectionId}"`);
    }
  });

  it('keeps mobile Quick Find and section jumping sticky below the desktop breakpoint', () => {
    expect(source).toContain('sticky top-0 z-20 space-y-1.5 bg-slate-950/95 py-1 backdrop-blur-sm lg:static lg:space-y-2 lg:bg-transparent lg:p-0 lg:backdrop-blur-none');
    expect(source).toContain('settings-section-nav-mobile grid! lg:hidden!');
    expect(source).toContain('id="settingsQuickFind"');
  });

  it('safely leaves active-section navigation usable when IntersectionObserver is unavailable', () => {
    expect(source).toContain("if (typeof IntersectionObserver === 'undefined') return;");
    expect(source).toContain('setActiveSettingsSection(sectionId);');
  });

  it('aligns Export and Import as equal-height full-width controls in one row', () => {
    expect(source).toContain('settings-backup-actions grid grid-cols-2 items-stretch gap-2');
    expect(source.match(/class="settings-backup-action-button h-11 w-full min-w-0/g) ?? []).toHaveLength(2);
    const actions = source.match(/<div class="settings-backup-actions[\s\S]*?<\/div>/)?.[0] ?? '';
    expect((actions.match(/<button\b/g) ?? [])).toHaveLength(2);
    expect(actions).not.toContain('rounded-lg border border-rose-900/60 bg-rose-950/15 p-1');
  });

  it('frames destructive replacement, import, and reset actions in rose-tinted surfaces', () => {
    expect(source).toContain('settings-cloud-recovery-panel border-rose-900/60! bg-rose-950/15!');
    expect(source).toContain('rounded-lg border border-rose-900/60 bg-rose-950/15 p-1');
    expect(source).toContain('settings-danger-zone border-rose-900/60! bg-rose-950/15!');
    expect(source).toContain("applicationRuntime.sync.syncCloudState('pull', { replaceLocalState: true })");
    expect(source).toContain("emitUiEvent('settings:backup-import-request')");
    expect(source).toContain('applicationRuntime.sync.resetWorkspace()');
    expect(source).toContain("translateText('Replace local portfolio from cloud')");
    expect(source).toContain("translateText('Reset local and cloud portfolio data')");
  });
});


describe('Settings layout consistency', () => {
  const styles = readStylesheet();

  it('keeps explicitly flex-based section headings and their info triggers on one aligned row', () => {
    const headingRule = styles.match(/.settings-desk\s+\.settings-section-heading\.flex\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(headingRule).toContain('display: flex;');
    expect(headingRule).toContain('align-items: center;');
    expect(headingRule).toContain('flex-wrap: wrap;');
    expect(styles).toContain('.settings-desk .settings-section-heading.flex > [data-info-tooltip]');
  });

  it('uses padded settings panels and consistent keyboard-accessible disclosure triggers', () => {
    const panelRule = styles.match(/.settings-desk\s+\.settings-panel\s*\{(?=[^}]*padding: clamp)([^}]*)\}/)?.[1] ?? '';
    const summaryRule = styles.match(/.settings-desk\s+\.settings-panel\s*>\s*summary\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(panelRule).toContain('padding: clamp(0.75rem, 1vw, 0.95rem);');
    expect(summaryRule).toContain('min-height: 2.75rem;');
    expect(summaryRule).toContain('padding: 0.65rem 0.8rem;');
    expect(styles).toContain('.settings-desk .settings-panel > summary:focus-visible');
  });

  it('keeps settings inputs full-width and portfolio action controls usable on narrow screens', () => {
    const fieldRule = styles.match(/.settings-desk \.settings-rules-form input,\s*.settings-desk \.settings-rules-form select\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(fieldRule).toContain('width: 100%;');
    expect(fieldRule).toContain('min-height: 2.75rem;');
    expect(styles).toContain('.settings-desk #portfolioSettingsForm > div:last-child > div');
    expect(styles).toContain('@media (max-width: 639px)');
    expect(styles).toContain('.settings-desk #portfolioSettingsForm > div:last-child button');
  });
});

describe('compact mobile Settings utility bar', () => {
  it('keeps Quick Find collapsed by default on narrow screens and available on desktop', () => {
    const source = readSettingsSource();
    expect(source).toContain('const [quickFindExpanded, setQuickFindExpanded] = useState(false)');
    expect(source).toContain('aria-expanded={quickFindExpanded}');
    expect(source).toContain('aria-controls="settingsQuickFindPanel"');
    expect(source).toContain("quickFindExpanded ? 'mt-1 block lg:mt-0' : 'mt-1 hidden lg:mt-0 lg:block'");
    expect(source).toContain('if (quickFindExpanded) settingsSearchInputRef.current?.focus()');
    expect(source).toContain('setQuickFindExpanded(false)');
    expect(source).toContain('min-h-11 w-full rounded-md');
  });
});
