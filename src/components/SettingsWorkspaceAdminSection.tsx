import { nonAuthFieldProps, nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import type { AuthUser } from '../services/api';
import { getAppLanguage, translateText, type AppLanguage } from '../services/i18n';
import { TableScrollRegion } from './TableScrollRegion';
import { TablePagination } from './TablePagination';
import { isUserEditDirty, type SettingsUserEditValues, type SettingsUsersPagination } from './settingsPresentation';

interface SettingsWorkspaceAdminSectionProps {
  account: AuthUser | null;
  userManagementOpen: boolean;
  setUserManagementOpen: (open: boolean) => void;
  newName: string;
  setNewName: (value: string) => void;
  newPassword: string;
  setNewPassword: (value: string) => void;
  newRole: 'guest' | 'admin';
  setNewRole: (value: 'guest' | 'admin') => void;
  newLanguage: AppLanguage;
  setNewLanguage: (value: AppLanguage) => void;
  savingUser: boolean;
  viewingUserId: string | null;
  handleCreateUser: (event: Event) => void | Promise<void>;
  users: AuthUser[];
  visibleUsers: AuthUser[];
  initialUsersLoading: boolean;
  editValues: Record<string, SettingsUserEditValues>;
  setEditValues: (value: Record<string, SettingsUserEditValues> | ((current: Record<string, SettingsUserEditValues>) => Record<string, SettingsUserEditValues>)) => void;
  handleViewAsUser: (user: AuthUser) => void | Promise<void>;
  handleUpdateUser: (userId: string) => void | Promise<void>;
  handleDeleteUser: (user: AuthUser) => void | Promise<void>;
  usersPagination: SettingsUsersPagination;
  usersError: string;
  usersSuccess: string;
  tenantDirectoryOpen: boolean;
  setTenantDirectoryOpen: (open: boolean) => void;
  LoadedTenantDirectoryPanel?: typeof import('./TenantDirectoryPanel').TenantDirectoryPanel;
  tenantDirectoryLoadFailed: boolean;
}

export function SettingsWorkspaceAdminSection({ account, userManagementOpen, setUserManagementOpen, newName, setNewName, newPassword, setNewPassword, newRole, setNewRole, newLanguage, setNewLanguage, savingUser, viewingUserId, handleCreateUser, users, visibleUsers, initialUsersLoading, editValues, setEditValues, handleViewAsUser, handleUpdateUser, handleDeleteUser, usersPagination, usersError, usersSuccess, tenantDirectoryOpen, setTenantDirectoryOpen, LoadedTenantDirectoryPanel, tenantDirectoryLoadFailed }: SettingsWorkspaceAdminSectionProps) {
  return (
    <>
{account?.role === "admin" && <section id="settings-access-section" class="settings-section" aria-labelledby="settingsAccessTitle">
        <div class="settings-section-heading">
          <h2 id="settingsAccessTitle">{translateText('Access management')}</h2>
          <p>{translateText('Manage administrator and guest accounts, roles, and portfolio access.')}</p>
        </div>
              <details
        id="settingsUserManagement"
        class="group settings-panel settings-user-panel space-y-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3"
        aria-labelledby="userManagementTitle"
        open={userManagementOpen}
        onToggle={(event) => setUserManagementOpen((event.currentTarget as HTMLDetailsElement).open)}
      >
        <summary class="settings-user-heading flex cursor-pointer list-none items-center justify-between gap-3 rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-500">
          <span class="min-w-0">
            <span id="userManagementTitle" class="block text-sm font-bold text-slate-200">{translateText('User management')}</span>
            <span class="mt-1 block max-w-prose text-[10px] leading-relaxed text-slate-500">{translateText('Admins share the owner workspace. Guests see only assigned read-only projections; they do not have independent portfolios.')}</span>
          </span>
          <span class="flex shrink-0 items-center gap-2">
            {account?.role === "admin" && <span class="rounded border border-emerald-900/50 bg-emerald-950/30 px-2 py-1 text-[10px] uppercase tracking-wider text-emerald-400">{translateText('Admin controls')}</span>}
            <span aria-hidden="true" class="text-slate-400 transition-transform group-open:rotate-180">⌄</span>
          </span>
        </summary>
        <div class="space-y-3 pt-2">
        <div class="settings-subsection-heading">
          <h3>{translateText('Create account')}</h3>
          <p>{translateText('Administrators share one owner workspace. Guests receive read-only projections for holdings explicitly assigned to them.')}</p>
        </div>
        {account?.role === "admin" ? <>
          <form onSubmit={handleCreateUser} class="settings-user-form grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_110px_120px_auto]">
            <input type="text" aria-label={translateText('User name')} minLength={2} maxLength={60} required value={newName} onInput={(event) => setNewName((event.target as HTMLInputElement).value)} placeholder={translateText('User name')} class="min-w-0 rounded border border-slate-700 bg-slate-900 px-2 py-2 text-xs text-white"  {...nonAuthTextFieldProps}/>
            <input type="password" aria-label={translateText('Password (6+ characters)')} minLength={6} maxLength={128} required value={newPassword} onInput={(event) => setNewPassword((event.target as HTMLInputElement).value)} placeholder={translateText('Password (6+ characters)')} class="min-w-0 rounded border border-slate-700 bg-slate-900 px-2 py-2 text-xs text-white"  {...nonAuthTextFieldProps}/>
            <select value={newRole} onChange={(event) => setNewRole((event.target as HTMLSelectElement).value as "guest" | "admin")} aria-label={translateText('New user role')} class="rounded border border-slate-700 bg-slate-900 px-2 py-2 text-center text-xs text-white" {...nonAuthFieldProps}><option class="text-center" value="guest">{translateText('Guest')}</option><option class="text-center" value="admin">{translateText('Admin')}</option></select>
            <select value={newLanguage} onChange={(event) => setNewLanguage((event.target as HTMLSelectElement).value as AppLanguage)} aria-label={translateText('New user language')} class="rounded border border-slate-700 bg-slate-900 text-center px-2 py-2 text-xs text-white" {...nonAuthFieldProps}><option class="text-center" value="en">{translateText('English')}</option><option class="text-center" value="ru">{translateText('Russian')}</option></select>
            <button type="submit" disabled={savingUser} class="min-h-11 min-w-11 rounded bg-cyan-800 px-3 py-2 text-xs font-bold text-cyan-100 hover:bg-cyan-700 disabled:opacity-50">{translateText('Add user')}</button>
          </form>
          <div class="settings-subsection-heading settings-existing-users-heading">
            <h3>{translateText('Existing accounts')}</h3>
            <p>{translateText('Review access, language, and account changes. Save is enabled only when a row has pending edits.')}</p>
          </div>
          <div id="settingsUsersCollection" class="min-w-0">
            <div class="settings-user-cards grid grid-cols-1 gap-3 md:hidden" aria-label={translateText('User management table')}>
              {initialUsersLoading && <p class="rounded-lg border border-slate-800 bg-slate-900/70 p-3 text-center text-xs text-slate-500" role="status">{translateText('Loading users…')}</p>}
              {visibleUsers.map((user) => <article key={user.id} class="settings-user-card rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                <div class="settings-user-card-heading">
                  <span class="min-w-0 break-words font-semibold text-slate-100">{editValues[user.id]?.name || user.name}</span>
                  {isUserEditDirty(user, editValues[user.id]) && <span class="settings-user-dirty">{translateText('Unsaved changes')}</span>}
                  <span class="shrink-0 rounded border border-slate-700 bg-slate-950/70 px-2 py-1 text-[10px] font-semibold text-slate-300">
                    {translateText((editValues[user.id]?.role ?? user.role) === 'admin' ? 'Admin' : 'Guest')}
                  </span>
                </div>
                <div class="settings-user-card-fields grid grid-cols-1 gap-2">
                  <label>
                    <span>{translateText('Name')}</span>
                    <input aria-label={translateText('Name for ') + user.name} value={editValues[user.id]?.name ?? user.name} onInput={(event) => setEditValues((current) => ({ ...current, [user.id]: { ...current[user.id], name: (event.target as HTMLInputElement).value } }))}  {...nonAuthTextFieldProps}/>
                  </label>
                  <label>
                    <span>{translateText('Role')}</span>
                    <select aria-label={translateText('Role for ') + user.name} value={editValues[user.id]?.role ?? user.role} onChange={(event) => setEditValues((current) => ({ ...current, [user.id]: { ...current[user.id], role: (event.target as HTMLSelectElement).value as "guest" | "admin" } }))} {...nonAuthFieldProps}>
                      <option value="guest">{translateText('Guest')}</option>
                      <option value="admin">{translateText('Admin')}</option>
                    </select>
                  </label>
                  <label>
                    <span>{translateText('Language')}</span>
                    <select aria-label={translateText('Language for ') + user.name} value={editValues[user.id]?.language ?? user.language ?? "en"} onChange={(event) => setEditValues((current) => ({ ...current, [user.id]: { ...current[user.id], language: (event.target as HTMLSelectElement).value as AppLanguage } }))} {...nonAuthFieldProps}>
                      <option value="en">{translateText('English')}</option>
                      <option value="ru">{translateText('Russian')}</option>
                    </select>
                  </label>
                  <label>
                    <span>{translateText('New password')}</span>
                    <input aria-label={translateText('New password for ') + user.name} type="password" minLength={6} maxLength={128} placeholder={translateText('Leave blank to keep')} value={editValues[user.id]?.password ?? ""} onInput={(event) => setEditValues((current) => ({ ...current, [user.id]: { ...current[user.id], password: (event.target as HTMLInputElement).value } }))}  {...nonAuthTextFieldProps}/>
                  </label>
                </div>
                <div class="settings-user-card-actions">
                  {user.role === 'guest'
                    ? <button
                        type="button"
                        aria-label={translateText('View as') + ' ' + user.name}
                        disabled={savingUser || viewingUserId !== null}
                        onClick={() => void handleViewAsUser(user)}
                        class="min-h-11 rounded border border-cyan-900/70 bg-cyan-950/60 px-3 py-2 text-xs font-semibold text-cyan-200 disabled:opacity-50"
                      >{viewingUserId === user.id ? translateText('Opening…') : translateText('View as')}</button>
                    : <span class="self-center text-[10px] text-slate-500" title={translateText('Admin accounts share the same owner workspace.')}>{translateText('Shared workspace')}</span>}
                  <button type="button" disabled={savingUser || viewingUserId !== null || !isUserEditDirty(user, editValues[user.id])} onClick={() => void handleUpdateUser(user.id)} class="min-h-11 rounded bg-slate-800 px-3 py-2 text-xs font-semibold text-cyan-300 disabled:opacity-50">{translateText('Save')}</button>
                  {user.id !== account.id && <button type="button" disabled={savingUser || viewingUserId !== null} onClick={() => void handleDeleteUser(user)} class="min-h-11 rounded bg-rose-950 px-3 py-2 text-xs font-semibold text-rose-300 disabled:opacity-50">{translateText('Delete')}</button>}
                </div>
              </article>)}
            </div>
            <div class="hidden min-w-0 md:block">
              <TableScrollRegion label={translateText('User management table')} className="table-scroll-wrapper settings-table-scroll"><table class="w-full min-w-[790px] text-left text-xs">
                <caption class="sr-only">{translateText('User management table')}</caption>
                <thead class="text-[10px] uppercase tracking-wider text-slate-500"><tr><th scope="col" class="p-2">{translateText('Name')}</th><th scope="col" class="p-2">{translateText('Role')}</th><th scope="col" class="p-2">{translateText('Language')}</th><th scope="col" class="p-2">{translateText('New password')}</th><th scope="col" class="p-2">{translateText('Actions')}</th></tr></thead>
                <tbody id="settingsUsersTableBody">
                  {initialUsersLoading && <tr><td colSpan={5} class="p-3 text-center text-xs text-slate-500" role="status">{translateText('Loading users…')}</td></tr>}
                  {visibleUsers.map((user) => <tr key={user.id} class="border-t border-slate-800">
                    <td class="p-2">
                      <input aria-label={translateText('Name for ') + user.name} value={editValues[user.id]?.name ?? user.name} onInput={(event) => setEditValues((current) => ({ ...current, [user.id]: { ...current[user.id], name: (event.target as HTMLInputElement).value } }))} class="w-full rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-white"  {...nonAuthTextFieldProps}/>
                      {isUserEditDirty(user, editValues[user.id]) && <small class="settings-user-dirty">{translateText('Unsaved changes')}</small>}
                    </td>
                    <td class="p-2"><select aria-label={translateText('Role for ') + user.name} value={editValues[user.id]?.role ?? user.role} onChange={(event) => setEditValues((current) => ({ ...current, [user.id]: { ...current[user.id], role: (event.target as HTMLSelectElement).value as "guest" | "admin" } }))} class="rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-center text-white" {...nonAuthFieldProps}><option class="text-center" value="guest">{translateText('Guest')}</option><option class="text-center" value="admin">{translateText('Admin')}</option></select></td>
                    <td class="p-2"><select aria-label={translateText('Language for ') + user.name} value={editValues[user.id]?.language ?? user.language ?? "en"} onChange={(event) => setEditValues((current) => ({ ...current, [user.id]: { ...current[user.id], language: (event.target as HTMLSelectElement).value as AppLanguage } }))} class="rounded border border-slate-700 bg-slate-900 text-center px-2 py-1.5 text-white" {...nonAuthFieldProps}><option class="text-center" value="en">{translateText('English')}</option><option class="text-center" value="ru">{translateText('Russian')}</option></select></td>
                    <td class="p-2"><input aria-label={translateText('New password for ') + user.name} type="password" minLength={6} maxLength={128} placeholder={translateText('Leave blank to keep')} value={editValues[user.id]?.password ?? ""} onInput={(event) => setEditValues((current) => ({ ...current, [user.id]: { ...current[user.id], password: (event.target as HTMLInputElement).value } }))} class="w-full rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-white"  {...nonAuthTextFieldProps}/></td>
                    <td class="whitespace-nowrap p-2">
                      {user.role === 'guest'
                        ? <button type="button" aria-label={translateText('View as') + ' ' + user.name} disabled={savingUser || viewingUserId !== null} onClick={() => void handleViewAsUser(user)} class="mr-2 min-h-11 rounded border border-cyan-900/70 bg-cyan-950/60 px-2 py-1.5 text-cyan-200 disabled:opacity-50">{viewingUserId === user.id ? translateText('Opening…') : translateText('View as')}</button>
                        : <span class="mr-2 text-[10px] text-slate-500" title={translateText('Admin accounts share the same owner workspace.')}>{translateText('Shared workspace')}</span>}
                      <button type="button" disabled={savingUser || viewingUserId !== null || !isUserEditDirty(user, editValues[user.id])} onClick={() => void handleUpdateUser(user.id)} class="mr-2 min-h-11 min-w-11 rounded bg-slate-800 px-2 py-1.5 text-cyan-300 disabled:opacity-50">{translateText('Save')}</button>
                      {user.id !== account.id && <button type="button" disabled={savingUser || viewingUserId !== null} onClick={() => void handleDeleteUser(user)} class="min-h-11 min-w-11 rounded bg-rose-950 px-2 py-1.5 text-rose-300 disabled:opacity-50">{translateText('Delete')}</button>}
                    </td>
                  </tr>)}</tbody>
              </table></TableScrollRegion>
            </div>
          </div>
          <TablePagination
            tableLabel={translateText('User management table')}
            page={usersPagination.currentPage}
            pageCount={usersPagination.pageCount}
            pageSize={usersPagination.pageSize}
            start={usersPagination.start}
            end={usersPagination.end}
            total={users.length}
            onPageChange={usersPagination.setPage}
            onPageSizeChange={usersPagination.setPageSize}
            controlsId="settingsUsersCollection"
            className="settings-user-pagination"
          />
        </> : <p class="text-xs text-slate-400">{translateText('Only administrators can view or manage the user list.')}</p>}
        {usersError && <p class="text-xs text-rose-300" role="alert">{usersError}</p>}
        {usersSuccess && <p class="text-xs text-emerald-300" role="status">{usersSuccess}</p>}
      </div>
      </details>
              {account?.role === 'admin' && <details
        class="settings-subsection"
        open={tenantDirectoryOpen}
        onToggle={(event) => setTenantDirectoryOpen((event.currentTarget as HTMLDetailsElement).open)}
      >
        <summary>{translateText('Portfolio ownership')}</summary>
        {tenantDirectoryOpen && (LoadedTenantDirectoryPanel ? (
          <LoadedTenantDirectoryPanel currentUser={account} />
        ) : (
          <div class="settings-panel text-xs text-slate-500" role="status">
            {tenantDirectoryLoadFailed
              ? translateText('Portfolio ownership could not be loaded.')
              : translateText('Loading portfolio ownership…')}
          </div>
        ))}
      </details>}
      </section>}


    </>
  );
}
