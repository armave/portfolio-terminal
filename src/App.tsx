import { AppShellView } from './components/appShell/AppShellView';
import { useAppShellState } from './components/appShell/useAppShellState';

export function App() {
  const shell = useAppShellState();
  return <AppShellView shell={shell} />;
}
