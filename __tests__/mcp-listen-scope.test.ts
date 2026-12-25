/**
 * Who may reach the MCP server port (mcpListenScope): the address check, a real
 * server in each scope, the settings migration and the Kotlin / i18n mirrors.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import {
  DEFAULT_MCP_LISTEN_SCOPE,
  MCP_LISTEN_SCOPES,
  isMcpListenScopeNarrower,
  mcpListenScopeFromStored,
  narrowerMcpListenScope,
  normalizeMcpListenScope,
  widerMcpListenScope,
} from '../lib/mcp-listen-scope';
import en from '../lib/i18n/locales/en';
import ja from '../lib/i18n/locales/ja';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mcp = require('../scripts/shelly-mcp-server.js');

const TS_IP = '100.64.0.1';
const LAN_IP = '192.0.2.10';

describe('scope parsing', () => {
  it('missing or unknown is device, everywhere', () => {
    for (const value of [undefined, null, '', 'Network', ' network', 'all', '0.0.0.0', 1, true, {}]) {
      expect(mcp.parseListenScope(value)).toBe('device');
      expect(normalizeMcpListenScope(value)).toBe('device');
    }
    for (const scope of MCP_LISTEN_SCOPES) {
      expect(mcp.parseListenScope(scope)).toBe(scope);
      expect(normalizeMcpListenScope(scope)).toBe(scope);
    }
  });

  it('binds loopback for device and for anything unknown', () => {
    expect(mcp.listenHost('device')).toBe('127.0.0.1');
    expect(mcp.listenHost(undefined)).toBe('127.0.0.1');
    expect(mcp.listenHost('tailscale')).toBe('0.0.0.0');
    expect(mcp.listenHost('network')).toBe('0.0.0.0');
  });

  it('orders the scopes narrowest first', () => {
    expect(isMcpListenScopeNarrower('device', 'tailscale')).toBe(true);
    expect(isMcpListenScopeNarrower('tailscale', 'network')).toBe(true);
    expect(isMcpListenScopeNarrower('network', 'network')).toBe(false);
    expect(widerMcpListenScope('device', 'tailscale')).toBe('tailscale');
    expect(narrowerMcpListenScope('network', 'tailscale')).toBe('tailscale');
  });
});

describe('connectionAllowed', () => {
  const allowed = mcp.connectionAllowed as (scope: unknown, local: unknown, remote: unknown) => boolean;

  it('accepts loopback in every scope, also mapped and IPv6', () => {
    for (const scope of MCP_LISTEN_SCOPES) {
      expect(allowed(scope, '127.0.0.1', '127.0.0.1')).toBe(true);
      expect(allowed(scope, '::ffff:127.0.0.1', '::ffff:127.0.0.1')).toBe(true);
      expect(allowed(scope, '::FFFF:127.0.0.1', '127.8.9.1')).toBe(true);
      expect(allowed(scope, '::1', '::1')).toBe(true);
    }
  });

  it('accepts exactly 100.64.0.0/10 on both ends, in the tailscale scope only', () => {
    for (const [ip, ok] of [
      ['100.63.255.255', false],
      ['100.64.0.0', true],
      ['100.127.255.255', true],
      ['100.128.0.0', false],
    ] as const) {
      expect(allowed('tailscale', TS_IP, ip)).toBe(ok);
      expect(allowed('tailscale', ip, TS_IP)).toBe(ok);
      expect(allowed('tailscale', `::ffff:${TS_IP}`, `::ffff:${ip}`)).toBe(ok);
      expect(allowed('device', TS_IP, ip)).toBe(false);
    }
  });

  it('refuses when the two ends are not of the same kind', () => {
    expect(allowed('tailscale', LAN_IP, TS_IP)).toBe(false);
    expect(allowed('tailscale', TS_IP, LAN_IP)).toBe(false);
    expect(allowed('tailscale', '127.0.0.1', TS_IP)).toBe(false);
    expect(allowed('tailscale', TS_IP, '127.0.0.1')).toBe(false);
    expect(allowed('tailscale', LAN_IP, LAN_IP)).toBe(false);
    expect(allowed('device', '127.0.0.1', LAN_IP)).toBe(false);
  });

  it('knows the Tailscale IPv6 prefix and no other', () => {
    const local = 'fd7a:115c:a1e0::1';
    expect(allowed('tailscale', local, 'FD7A:115C:A1E0:ab12::2')).toBe(true);
    expect(allowed('device', local, local)).toBe(false);
    for (const other of ['fd7a:115c:a1e1::1', 'fd7a:115c:a1e::1', 'fe80::1', 'fe80::1%wlan0', '2001:db8::1', '::', '::2']) {
      expect(allowed('tailscale', local, other)).toBe(false);
      expect(allowed('tailscale', other, other)).toBe(false);
    }
  });

  it('refuses malformed and missing addresses', () => {
    const garbage = [
      undefined, null, '', 0, {}, 'localhost', '127.0.0.1 ', '127.1', '100.64.0', '100.64.0.256', '100.064.0.1',
      '100.64.0.1:8767', '::ffff:100.64.0', '::ffff:999.0.0.1', '::ffff:6440:1', '::1x', 'fd7a:115c:a1e0:zz::1', 'x127.0.0.1',
    ];
    for (const bad of garbage) {
      expect(allowed('tailscale', bad, bad)).toBe(false);
      expect(allowed('device', bad, bad)).toBe(false);
      expect(allowed('tailscale', '127.0.0.1', bad)).toBe(false);
      expect(allowed('tailscale', TS_IP, bad)).toBe(false);
    }
  });

  it('treats an unknown scope as device; network accepts anyone', () => {
    expect(allowed(undefined, TS_IP, TS_IP)).toBe(false);
    expect(allowed('NETWORK', LAN_IP, LAN_IP)).toBe(false);
    expect(allowed(undefined, '127.0.0.1', '127.0.0.1')).toBe(true);
    expect(allowed('network', LAN_IP, LAN_IP)).toBe(true);
  });
});

describe('real server', () => {
  let server: http.Server | null = null;
  afterEach(async () => {
    if (server) await new Promise((r) => server!.close(r));
    server = null;
  });

  async function start(scope: string, addresses?: { local: string; remote: string }) {
    const handle = jest.fn(async () => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'ok' }));
    const log = jest.fn();
    const s: http.Server = mcp.createMcpHttpServer({ handler: { handle }, scope, log, ...(addresses ? { addressesOf: () => addresses } : {}) });
    server = s;
    await new Promise<void>((r) => s.listen(0, mcp.listenHost(scope), r));
    return { handle, log, address: s.address() as net.AddressInfo };
  }

  /** Sends a request over loopback and returns every byte that came back. */
  function exchange(port: number): Promise<string> {
    return new Promise((resolve) => {
      let got = '';
      const socket = net.connect(port, '127.0.0.1');
      socket.on('connect', () => socket.write('GET /mcp HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      socket.on('data', (d) => { got += d.toString(); });
      socket.on('error', () => {});
      socket.on('close', () => resolve(got));
    });
  }

  it.each(MCP_LISTEN_SCOPES)('serves a loopback client in the %s scope', async (scope) => {
    const { handle, address } = await start(scope);
    expect(address.address).toBe(scope === 'device' ? '127.0.0.1' : '0.0.0.0');
    expect(await exchange(address.port)).toMatch(/^HTTP\/1\.1 200 [\s\S]*\bok\b/);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('drops a refused connection without a response and without calling the handler', async () => {
    const { handle, log, address } = await start('tailscale', { local: LAN_IP, remote: '192.0.2.20' });
    expect(await exchange(address.port)).toBe('');
    expect(await exchange(address.port)).toBe('');
    expect(handle).not.toHaveBeenCalled();
    // One line for all of them, and no peer address in it.
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).not.toContain('192.0.2');
  });

  it('serves Tailscale peers in the tailscale scope, not in the device scope', async () => {
    const peers = { local: TS_IP, remote: '100.100.0.2' };
    const open = await start('tailscale', peers);
    expect(await exchange(open.address.port)).toMatch(/200/);
    await new Promise((r) => server!.close(r));
    const closed = await start('device', peers);
    expect(await exchange(closed.address.port)).toBe('');
    expect(closed.handle).not.toHaveBeenCalled();
  });
});

describe('scope for stored settings', () => {
  it.each([
    [undefined, 'device'],
    [null, 'device'],
    [{}, 'device'],
    [{ mcpServerEnabled: false }, 'device'],
    [{ mcpServerEnabled: 'true' }, 'device'],
    [{ mcpServerEnabled: true }, 'tailscale'],
    [{ mcpServerEnabled: true, mcpListenScope: 'device' }, 'device'],
    [{ mcpServerEnabled: true, mcpListenScope: 'network' }, 'network'],
    [{ mcpServerEnabled: false, mcpListenScope: 'tailscale' }, 'tailscale'],
    [{ mcpServerEnabled: true, mcpListenScope: 'everyone' }, 'device'],
    [{ mcpServerEnabled: true, mcpListenScope: null }, 'device'],
  ] as const)('%j -> %s', (stored, expected) => {
    expect(mcpListenScopeFromStored(stored)).toBe(expected);
  });
});

describe('kept in sync', () => {
  const root = path.join(__dirname, '..');
  const kotlin = fs.readFileSync(
    path.join(root, 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/McpAutostartStore.kt'), 'utf8');

  it('the script, TypeScript and Kotlin know the same scopes and default', () => {
    expect(mcp.LISTEN_SCOPES).toEqual([...MCP_LISTEN_SCOPES]);
    const list = /LISTEN_SCOPES = \w+\(([^)]*)\)/.exec(kotlin)![1];
    const names = list.split(',').map((item) => item.trim())
      .map((item) => (item.startsWith('"') ? item.slice(1, -1) : new RegExp(`${item} = "(\\w+)"`).exec(kotlin)![1]));
    expect(names).toEqual([...MCP_LISTEN_SCOPES]);
    expect(kotlin).toContain(`const val DEFAULT_LISTEN_SCOPE = "${DEFAULT_MCP_LISTEN_SCOPE}"`);
  });

  it('every choice has a label and an explanation, and network says it is not encrypted', () => {
    for (const locale of [en, ja] as Array<Record<string, string>>) {
      for (const scope of MCP_LISTEN_SCOPES) {
        expect(locale[`settings.mcp_listen_scope.${scope}`]).toBeTruthy();
        expect(locale[`settings.mcp_listen_scope.${scope}_desc`]).toBeTruthy();
      }
    }
    expect((en as Record<string, string>)['settings.mcp_listen_scope.network']).toMatch(/not encrypted/i);
    expect((ja as Record<string, string>)['settings.mcp_listen_scope.network']).toContain('暗号化なし');
  });
});
