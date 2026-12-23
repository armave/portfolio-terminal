import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { useApplicationRuntime } from '../ui/ApplicationRuntimeContext';
import { translateText } from '../services/i18n';
import type { AuthUser } from '../services/api';

interface SettingsPreferencesSectionProps {
  account: AuthUser | null;
  savingLanguage: boolean;
  handleLanguageChange: (event: Event) => void | Promise<void>;
  languageError: string;
}

export function SettingsPreferencesSection({ account, savingLanguage, handleLanguageChange, languageError }: SettingsPreferencesSectionProps) {
  const applicationRuntime = useApplicationRuntime();
  return (
    <>
      <section id="settings-account-section" class="settings-section" aria-labelledby="settingsAccountTitle">
        <div class="settings-section-heading">
          <h2 id="settingsAccountTitle">{translateText('Account & Preferences')}</h2>
          <p>{translateText('Manage your sign-in identity and language preference.')}</p>
        </div>
        <div class="settings-toolbar settings-toolbar--organized w-full py-1">
          <div class="settings-toolbar__card settings-account-card flex flex-col gap-3" role="group" aria-label={translateText('Account actions')}>
            <div class="settings-account-summary flex flex-wrap items-center justify-between gap-3">
              <div class="settings-account-identity flex min-w-0 flex-wrap items-center gap-2">
                <span class="text-sm font-bold text-slate-200">{account?.name || translateText('Account information unavailable')}</span>
                {account && <span class="rounded bg-slate-800 px-2 py-1 uppercase text-[10px] font-bold text-cyan-300">{account.role}</span>}
              </div>
              {account && <label class="settings-account-language flex flex-wrap items-center gap-2 text-[10px] uppercase tracking-wider text-slate-500">
                {translateText('Language')}
                <select aria-label={translateText('Account language')} value={account.language ?? "en"} disabled={savingLanguage} onChange={(event) => void handleLanguageChange(event)} class="h-8 rounded border border-slate-700 bg-slate-900 text-center px-2 text-xs text-slate-300" {...nonAuthFieldProps}>
                  <option value="en">English</option>
                  <option value="ru">Russian</option>
                </select>
              </label>}
            </div>
            {languageError && <span role="alert" class="text-[10px] text-rose-300">{languageError}</span>}
            {!account?.isImpersonating && <div class={'settings-account-actions grid grid-cols-1 gap-2 ' + (account?.role === 'guest' ? 'settings-account-actions--guest' : '')}>
              <button type="button" onClick={() => { void applicationRuntime.auth.logout(); }} class="h-9 rounded border border-slate-600 bg-slate-800 px-2.5 text-xs font-bold text-slate-300 hover:bg-slate-700">{translateText('Sign out')}</button>
            </div>}
          </div>
        </div>
      </section>


    </>
  );
}
