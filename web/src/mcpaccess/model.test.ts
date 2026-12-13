import { describe, expect, it } from 'vitest';
import { parseRoute } from '../lib/router';
import { insecureAddress, keyExamples, mcpUrl } from './model';

describe('MCP access', () => {
  it('flags plain HTTP away from this computer', () => {
    expect(insecureAddress({ protocol: 'https:', hostname: 'hub.example.com' })).toBe(false);
    expect(insecureAddress({ protocol: 'http:', hostname: '127.0.0.1' })).toBe(false);
    expect(insecureAddress({ protocol: 'http:', hostname: 'localhost' })).toBe(false);
    expect(insecureAddress({ protocol: 'http:', hostname: '100.88.4.12' })).toBe(true);
  });

  it('gives examples that carry the address and the key', () => {
    const url = mcpUrl('https://hub.example.com');
    expect(url).toBe('https://hub.example.com/mcp');
    const ex = keyExamples(url, 'nbk_abc');
    expect(ex.map((e) => e.id)).toEqual(['claude', 'json', 'codex', 'realtime', 'curl']);
    for (const e of ex) expect(e.text).toContain(url);
    expect(JSON.parse(ex[1].text).mcpServers.nextboard.headers.Authorization).toBe('Bearer nbk_abc');
  });

  it('routes the consent page', () => {
    expect(parseRoute('/connect/ar_abc123')).toEqual({ page: 'connect', id: 'ar_abc123' });
    expect(parseRoute('/settings/mcp-access')).toEqual({ page: 'settings', pane: 'mcp-access' });
  });
});
