import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsPanel } from '../src/components/Settings';
import { agentState, native, settingsTab } from '../src/store';
import type { AgentState } from '../src/types';

function state(): AgentState {
  return {
    config: { auto_approve: false, custom_instructions: '', max_rounds: 25 },
    skills: [], prompts: [], mcp: [], tools: [], tools_enabled: true,
    memory: { managed: true, status: 'connected', directory: 'C:\\River profile\\memory', url: 'http://127.0.0.1:9000/memmcp', ui_url: 'http://127.0.0.1:9000/?token=test-token' },
  } as AgentState;
}

afterEach(() => {
  cleanup();
  agentState.value = null;
  settingsTab.value = 'general';
  vi.restoreAllMocks();
});

it('opens the managed memory UI through the context-aware settings link operation', async () => {
  const invoke = vi.spyOn(native, 'invoke').mockResolvedValue({});
  agentState.value = state();
  settingsTab.value = 'mcp';
  render(<SettingsPanel />);
  expect((screen.getByLabelText(/Local memory directory/) as HTMLInputElement).value).toBe('C:\\River profile\\memory');
  fireEvent.click(screen.getByRole('button', { name: 'Open River memory' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('shell_settings', {
    operation: 'link_open', url: 'http://127.0.0.1:9000/?token=test-token',
  }));
  invoke.mockClear();
  fireEvent.click(screen.getByRole('link', { name: 'http://127.0.0.1:9000/memmcp' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('shell_settings', expect.objectContaining({ operation: 'link_open' })));
});

it('saves an external memory MCP independently and keeps its UI accessible while disconnected', async () => {
  const s = state();
  s.config.memory_mcp = { id: 'river-memory', name: 'River memory', url: 'http://localhost:9001/memmcp', enabled: true } as NonNullable<AgentState['config']['memory_mcp']>;
  s.memory = { managed: false, status: 'error', error: 'Connection refused', url: 'http://localhost:9001/memmcp', ui_url: 'http://localhost:9001/ui/' };
  const invoke = vi.spyOn(native, 'invoke').mockResolvedValue(s);
  agentState.value = s;
  settingsTab.value = 'mcp';
  render(<SettingsPanel />);
  expect(screen.getByText('Connection refused')).toBeTruthy();
  expect((screen.getByLabelText('Server memory directory') as HTMLInputElement).placeholder).toBe('Available after connecting');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('shell_agent', expect.objectContaining({
    operation: 'config_set', memory_mcp: expect.objectContaining({ url: 'http://localhost:9001/memmcp', enabled: true }),
  })));
  fireEvent.click(screen.getByRole('button', { name: 'Open River memory' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('shell_settings', { operation: 'link_open', url: 'http://localhost:9001/ui/' }));
});

it('shows the resolved default without saving it as an override and restores it when cleared', async () => {
  const s = state();
  const invoke = vi.spyOn(native, 'invoke').mockResolvedValue(s);
  agentState.value = s;
  settingsTab.value = 'mcp';
  render(<SettingsPanel />);
  const field = screen.getByLabelText(/Local memory directory/) as HTMLInputElement;
  expect(field.value).toBe(s.memory!.directory);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('shell_agent', expect.objectContaining({ operation: 'config_set', memory_directory: null })));
  invoke.mockClear();
  fireEvent.input(field, { target: { value: 'D:\\Custom memory' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('shell_agent', expect.objectContaining({ memory_directory: 'D:\\Custom memory' })));
  fireEvent.input(field, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(field.value).toBe(s.memory!.directory));
});

it('shows a server-reported directory read-only without treating it as a local override', async () => {
  const s = state();
  s.config.memory_mcp = { id: 'river-memory', name: 'River memory', url: 'http://localhost:9001/memmcp', enabled: true } as NonNullable<AgentState['config']['memory_mcp']>;
  s.memory = { managed: false, status: 'connected', directory: '/srv/shared-memory/', url: 'http://localhost:9001/memmcp' };
  const invoke = vi.spyOn(native, 'invoke').mockResolvedValue(s);
  agentState.value = s;
  settingsTab.value = 'mcp';
  render(<SettingsPanel />);
  const field = screen.getByLabelText('Server memory directory') as HTMLInputElement;
  expect(field.value).toBe('/srv/shared-memory/');
  expect(field.readOnly).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('shell_agent', expect.objectContaining({ memory_directory: null })));
  agentState.value = { ...s, memory: { ...s.memory, directory: null } };
  await waitFor(() => expect(field.placeholder).toBe('Not reported by this server'));
  expect(field.value).toBe('');
});
