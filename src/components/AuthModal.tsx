
import { bootstrapAdmin, getAuthStatus, loginAccount, prepareSessionStartupBundle } from "../services/api";
import { useState, useEffect, useRef } from "preact/hooks";
import { getGatewaySecret } from "../services/storage";
import { useDialogFocus } from "../ui/dialogFocus";
import { getAppLanguage, translateText } from "../services/i18n";

export interface AuthModalProps {
  isOpen: boolean;
  onSaveSecret: (sessionToken: string) => boolean | void | Promise<boolean | void>;
}

export function AuthModal({ isOpen, onSaveSecret }: AuthModalProps) {
  const [setupRequired, setSetupRequired] = useState(false);
  const [statusLoading, setStatusLoading] = useState(true);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [bootstrapSecret, setBootstrapSecret] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!isOpen) {
      setShowPassword(false);
      if (passwordRef.current) passwordRef.current.type = 'password';
    }
  }, [isOpen]);
  useDialogFocus(dialogRef, { active: isOpen, initialFocusRef: nameRef });

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    setStatusLoading(true);
    setError("");
    getAuthStatus()
      .then((status) => {
        if (!active) return;
        setSetupRequired(status.setupRequired);
        if (status.setupRequired) setBootstrapSecret(getGatewaySecret());
      })
      .catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : translateText('Could not connect to the authentication service.', getAppLanguage())); })
      .finally(() => { if (active) setStatusLoading(false); });
    return () => { active = false; };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && !statusLoading) nameRef.current?.focus();
  }, [isOpen, statusLoading]);

  const handleSubmit = async (event: Event) => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.startupPreflightAuthModal = 'submit-start';
      try { window.sessionStorage.setItem('pn-startup-auth-modal', 'submit-start'); } catch { /* diagnostics only */ }
    }
    event.preventDefault();
    setShowPassword(false);
    if (passwordRef.current) passwordRef.current.type = 'password';
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const session = setupRequired
        ? await bootstrapAdmin(name.trim(), password, bootstrapSecret)
        : await loginAccount(name.trim(), password);
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.startupPreflightAuthSession = 'returned';
        try { window.sessionStorage.setItem('pn-startup-auth-modal', 'session-returned'); } catch { /* diagnostics only */ }
      }
      // The auth form owns session issuance, so prepare the one-hop bundle here
      // before any app-level identity/session activation work can begin.
      if (typeof document !== 'undefined') document.documentElement.dataset.startupPreflightAuthModal = 'submit';
      console.warn('[startup-preflight] AuthModal submit reached');
      if (!(await prepareSessionStartupBundle(session.token))) {
        throw new Error(translateText('The new account session could not be validated.', getAppLanguage()));
      }
      const accepted = await onSaveSecret(session.token);
      if (accepted === false) throw new Error(translateText('The account was created, but this device could not establish its session.', getAppLanguage()));
      if (setupRequired) setSetupRequired(false);
      setPassword("");
      setBootstrapSecret("");
    } catch (reason) {
      setPassword("");
      setError(reason instanceof Error ? reason.message : translateText('Authentication failed.', getAppLanguage()));
      if (setupRequired) {
        const status = await getAuthStatus().catch(() => null);
        if (status) setSetupRequired(status.setupRequired);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div ref={dialogRef} class="auth-card auth-dialog-surface border-card" role="dialog" aria-modal="true" aria-labelledby="authModalTitle" aria-busy={submitting} tabIndex={-1}>
      <div class="space-y-1">
        <h2 id="authModalTitle" class="text-sm font-bold text-emerald-400 tracking-wider uppercase">
          {setupRequired ? translateText('Create administrator account', getAppLanguage()) : translateText('Portfolio Navigator sign in', getAppLanguage())}
        </h2>
        <p class="text-xs text-slate-400">
          {setupRequired
            ? translateText('Initial setup is one-time. Use the Worker Gateway Secret to create the first admin account.', getAppLanguage())
            : translateText('Sign in with the account created by an administrator.', getAppLanguage())}
        </p>
      </div>
      {statusLoading ? <p class="auth-feedback auth-feedback--status text-xs text-slate-400" role="status">{translateText('Checking account setup…', getAppLanguage())}</p> : (
        <form onSubmit={handleSubmit} class="auth-form flex flex-col gap-2 pt-2">
          <label class="flex flex-col gap-1 text-xs text-slate-400">
            {translateText('Name', getAppLanguage())}
            <input id="authUserName" name="username" ref={nameRef} type="text" value={name}
              onInput={(event) => setName((event.target as HTMLInputElement).value)}
              minLength={2} maxLength={60} required autoComplete="username" disabled={submitting}
              class="auth-input min-h-11 bg-slate-900 text-slate-200 border border-slate-700 rounded px-3 py-2 text-base sm:text-xs focus:outline-none focus:border-cyan-500" />
          </label>
          <label class="flex flex-col gap-1 text-xs text-slate-400">
            {translateText('Password', getAppLanguage())}
            <div class="flex items-stretch gap-2">
              <input id="authPassword" name="password" ref={passwordRef} type="password" value={password}
                onInput={(event) => setPassword((event.target as HTMLInputElement).value)}
                minLength={6} maxLength={128} required autoComplete={setupRequired ? "new-password" : "current-password"} disabled={submitting}
                class="auth-input min-h-11 min-w-0 flex-1 bg-slate-900 text-slate-200 border border-slate-700 rounded px-3 py-2 text-base sm:text-xs focus:outline-none focus:border-cyan-500" />
              <button type="button" disabled={submitting} onClick={() => {
                const nextShowPassword = !showPassword;
                setShowPassword(nextShowPassword);
                if (passwordRef.current) passwordRef.current.type = nextShowPassword ? 'text' : 'password';
              }}
                aria-pressed={showPassword}
                aria-label={translateText(showPassword ? 'Hide password' : 'Show password', getAppLanguage())}
                class="min-h-11 min-w-11 inline-flex items-center justify-center rounded border border-slate-700 bg-slate-800 px-3 text-slate-300 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950">
                <span aria-hidden="true">{showPassword ? '◉' : '◉̸'}</span>
              </button>
            </div>
            {setupRequired && <span class="text-[10px] text-slate-500">{translateText('Use at least 6 characters.', getAppLanguage())}</span>}
          </label>
          {setupRequired && <label class="flex flex-col gap-1 text-xs text-slate-400">
            {translateText('Gateway Secret', getAppLanguage())}
            <input id="bootstrapSecret" name="bootstrapSecret" type="password" value={bootstrapSecret}
              onInput={(event) => setBootstrapSecret((event.target as HTMLInputElement).value)}
              required autoComplete="off" disabled={submitting}
              class="auth-input min-h-11 bg-slate-900 text-slate-200 border border-slate-700 rounded px-3 py-2 text-base sm:text-xs focus:outline-none focus:border-cyan-500" />
          </label>}
          <button type="submit" disabled={submitting} class="auth-submit-button min-h-11 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-black text-xs font-bold px-4 py-2 rounded transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950">
            {submitting ? translateText('Loading portfolio…', getAppLanguage()) : setupRequired ? translateText('Create admin account', getAppLanguage()) : translateText('Sign in', getAppLanguage())}
          </button>
          {submitting && <div class="auth-feedback auth-feedback--pending flex items-center justify-center gap-2 rounded border border-cyan-900/70 bg-cyan-950/30 px-3 py-3 text-xs text-cyan-200" role="status" aria-live="polite">
            <span class="h-4 w-4 animate-spin rounded-full border-2 border-cyan-300/30 border-t-cyan-300" aria-hidden="true" />
            <span>{translateText('Loading your portfolio and assigned stocks. Please wait…', getAppLanguage())}</span>
          </div>}
        </form>
      )}
      {error && <p class="auth-feedback auth-feedback--error text-xs text-red-400" role="alert">{error}</p>}
    </div>
  );
}
