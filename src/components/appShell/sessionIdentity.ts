export interface AppShellIdentityUser {
  id: string;
  role: string;
}

export function getAppShellUserIdentity(user: AppShellIdentityUser | null): string | null {
  return user ? `${user.role}:${user.id}` : null;
}
