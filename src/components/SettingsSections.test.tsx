import { describe, expect, it } from 'vitest';
import { SettingsPreferencesSection } from './SettingsPreferencesSection';

interface TestVNode {
  type: unknown;
  props: { children?: unknown; [key: string]: unknown };
}

function collectNodes(value: unknown, nodes: TestVNode[] = []): TestVNode[] {
  if (Array.isArray(value)) value.forEach(item => collectNodes(item, nodes));
  else if (value && typeof value === 'object' && 'type' in value && 'props' in value) {
    const node = value as TestVNode;
    nodes.push(node);
    collectNodes(node.props.children, nodes);
  }
  return nodes;
}

function textContent(value: unknown): string {
  if (value === null || value === undefined || typeof value === 'boolean') return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(textContent).join('');
  if (value && typeof value === 'object' && 'props' in value) {
    return textContent((value as TestVNode).props.children);
  }
  return '';
}

describe('Settings extracted presentation sections', () => {
  it('keeps the Account & Preferences section ID in a fragment-only sibling', () => {
    const tree = SettingsPreferencesSection({
      account: null,
      savingLanguage: false,
      handleLanguageChange: () => undefined,
      languageError: '',
      onLogout: () => undefined
    });
    const nodes = collectNodes(tree);
    expect(nodes.some(node => node.type === 'section' && node.props.id === 'settings-account-section')).toBe(true);
    expect(textContent(tree)).toContain('Account & Preferences');
  });
});
