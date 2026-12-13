import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  getActivePortfolioStorageScope,
  getWorkspaceDisclosurePreference,
  saveWorkspaceDisclosurePreference
} from '../services/storage';

interface DeviceDisclosureState {
  key: string;
  scope: string;
  open: boolean;
}

/** Device-local, account-scoped state for a persistent expandable UI section. */
export function useDeviceDisclosure(
  key: string,
  defaultOpen = false
): readonly [boolean, (open: boolean) => void] {
  const scope = getActivePortfolioStorageScope();
  const [savedState, setSavedState] = useState<DeviceDisclosureState>(() => ({
    key,
    scope,
    open: getWorkspaceDisclosurePreference(key, defaultOpen)
  }));

  const open = savedState.key === key && savedState.scope === scope
    ? savedState.open
    : getWorkspaceDisclosurePreference(key, defaultOpen);

  useEffect(() => {
    setSavedState({
      key,
      scope,
      open: getWorkspaceDisclosurePreference(key, defaultOpen)
    });
  }, [key, scope, defaultOpen]);

  const setOpen = useCallback((nextOpen: boolean) => {
    saveWorkspaceDisclosurePreference(key, nextOpen);
    setSavedState({ key, scope, open: nextOpen });
  }, [key, scope]);

  return [open, setOpen] as const;
}
