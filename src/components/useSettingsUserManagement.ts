import { useEffect, useRef, useState } from 'preact/hooks';
import { createUser, deleteUser, listUsers, updateUser, type AuthUser } from '../services/api';
import { emitUiEvent } from '../ui/uiEventBus';
import { logSafeDiagnostic } from '../services/safeDiagnostics';
import { translateText, type AppLanguage } from '../services/i18n';
import { sliceTablePage, useTablePagination } from '../ui/useTablePagination';
import type { SettingsUserEditValues } from './settingsPresentation';

interface UseSettingsUserManagementOptions {
  currentUser: AuthUser | null;
  account: AuthUser | null;
  onAccountUpdated: (user: AuthUser) => void;
  userManagementOpen: boolean;
}

/** Owns the admin directory's UI state and request lifecycle, not account authorization. */
export function useSettingsUserManagement({
  currentUser,
  account,
  onAccountUpdated,
  userManagementOpen
}: UseSettingsUserManagementOptions) {
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [usersScopeKey, setUsersScopeKey] = useState<string | null>(null);
  const currentUserScopeKey = JSON.stringify([currentUser?.id ?? null, currentUser?.role ?? null]);
  const userManagementOpenRef = useRef(userManagementOpen);
  userManagementOpenRef.current = userManagementOpen;
  const scopedUsers = usersScopeKey === currentUserScopeKey ? users : [];
  const [usersError, setUsersError] = useState("");
  const [usersSuccess, setUsersSuccess] = useState("");
  const [initialUsersLoading, setInitialUsersLoading] = useState(false);
  const [viewingUserId, setViewingUserId] = useState<string | null>(null);
  const usersLoadGenerationRef = useRef(0);
  const operationGenerationRef = useRef(0);
  const [newName, setNewName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<"guest" | "admin">("guest");
  const [newLanguage, setNewLanguage] = useState<AppLanguage>("en");
  const [savingUser, setSavingUser] = useState(false);
  const [editValues, setEditValues] = useState<Record<string, SettingsUserEditValues>>({});
  const usersPagination = useTablePagination('settings-users', scopedUsers.length, 10);
  const visibleUsers = sliceTablePage(scopedUsers, usersPagination.currentPage, usersPagination.pageSize);

  // User-directory state and mutation callbacks are scoped to one signed-in identity.
  useEffect(() => {
    const generation = ++operationGenerationRef.current;
    usersLoadGenerationRef.current += 1;
    setUsers([]);
    setUsersScopeKey(null);
    setEditValues({});
    setUsersError("");
    setUsersSuccess("");
    setInitialUsersLoading(false);
    setSavingUser(false);
    setViewingUserId(null);
    setNewName("");
    setNewPassword("");
    setNewRole("guest");
    setNewLanguage("en");
    return () => {
      if (operationGenerationRef.current === generation) operationGenerationRef.current += 1;
    };
  }, [currentUser?.id, currentUser?.role]);

  const refreshUsers = async () => {
    // Only request the admin directory while its disclosure panel is open.
    // Ignore late responses after collapse or an account/role transition.
    const generation = ++usersLoadGenerationRef.current;
    if (currentUser?.role !== "admin" || !userManagementOpenRef.current) {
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
      setUsersScopeKey(currentUserScopeKey);
      setEditValues(Object.fromEntries(records.map((user) => [user.id, { name: user.name, role: user.role, language: user.language ?? "en", password: "" }])));
      setUsersError("");
    } catch (error) {
      if (generation !== usersLoadGenerationRef.current) return;
      logSafeDiagnostic('warn', 'auth', error);
      setUsersError(translateText('Could not load users.'));
    }
  };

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
    const operationGeneration = operationGenerationRef.current;
    setSavingUser(true);
    setUsersError("");
    setUsersSuccess("");
    try {
      await createUser({ name: newName.trim(), password: newPassword, role: newRole, language: newLanguage });
      if (operationGeneration !== operationGenerationRef.current) return;
      setNewName("");
      setNewPassword("");
      setNewRole("guest");
      setNewLanguage("en");
      await refreshUsers();
    } catch (error) {
      logSafeDiagnostic('warn', 'auth', error);
      if (operationGeneration === operationGenerationRef.current) {
        setUsersError(translateText('Could not create user.'));
      }
    } finally {
      if (operationGeneration === operationGenerationRef.current) setSavingUser(false);
    }
  };

  const handleUpdateUser = async (userId: string) => {
    const user = scopedUsers.find((record) => record.id === userId);
    const values = editValues[userId];
    if (!user || !values || savingUser) return;
    const operationGeneration = operationGenerationRef.current;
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
      if (operationGeneration !== operationGenerationRef.current) return;
      if (updated.id === account?.id) {
        onAccountUpdated(updated);
        emitUiEvent('auth:user-changed', { user: updated });
      }
      await refreshUsers();
    } catch (error) {
      logSafeDiagnostic('warn', 'auth', error);
      if (operationGeneration === operationGenerationRef.current) {
        setUsersError(translateText('Could not update user.'));
      }
    } finally {
      if (operationGeneration === operationGenerationRef.current) setSavingUser(false);
    }
  };

  const handleViewAsUser = async (user: AuthUser) => {
    if (savingUser || viewingUserId || account?.role !== 'admin' || user.role !== 'guest') return;
    const operationGeneration = operationGenerationRef.current;
    setViewingUserId(user.id);
    setUsersError("");
    setUsersSuccess("");
    try {
      const error = await new Promise<string | undefined>((resolve) => {
        emitUiEvent('auth:admin-preview-start', { userId: user.id, resolve });
      });
      if (error && operationGeneration === operationGenerationRef.current) {
        logSafeDiagnostic('warn', 'auth');
        setUsersError(translateText('Could not open guest preview.'));
      }
    } catch (error) {
      logSafeDiagnostic('warn', 'auth', error);
      if (operationGeneration === operationGenerationRef.current) {
        setUsersError(translateText('Could not open guest preview.'));
      }
    } finally {
      if (operationGeneration === operationGenerationRef.current) setViewingUserId(null);
    }
  };

  const handleDeleteUser = async (user: AuthUser) => {
    if (savingUser) return;
    const operationGeneration = operationGenerationRef.current;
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
      if (operationGeneration !== operationGenerationRef.current) return;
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
      if (operationGeneration === operationGenerationRef.current) {
        setUsersError(translateText('Could not delete user.'));
      }
    } finally {
      if (operationGeneration === operationGenerationRef.current) setSavingUser(false);
    }
  };

  return {
    users: scopedUsers,
    usersError,
    usersSuccess,
    initialUsersLoading,
    viewingUserId,
    newName,
    setNewName,
    newPassword,
    setNewPassword,
    newRole,
    setNewRole,
    newLanguage,
    setNewLanguage,
    savingUser,
    editValues,
    setEditValues,
    handleCreateUser,
    handleViewAsUser,
    handleUpdateUser,
    handleDeleteUser,
    usersPagination,
    visibleUsers
  };
}
