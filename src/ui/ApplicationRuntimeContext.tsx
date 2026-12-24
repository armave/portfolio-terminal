import { createContext, h } from 'preact';
import { useContext } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { ApplicationRuntime } from '../application/applicationRuntime';

const ApplicationRuntimeContext = createContext<ApplicationRuntime | null>(null);

export interface ApplicationRuntimeProviderProps {
  runtime: ApplicationRuntime;
  children: ComponentChildren;
}

export function ApplicationRuntimeProvider({ runtime, children }: ApplicationRuntimeProviderProps) {
  return h(ApplicationRuntimeContext.Provider, { value: runtime }, children);
}

export function useApplicationRuntime(): ApplicationRuntime {
  const runtime = useContext(ApplicationRuntimeContext);
  if (!runtime) throw new Error('Application runtime context is not available.');
  return runtime;
}
