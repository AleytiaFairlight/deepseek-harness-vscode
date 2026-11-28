import * as vscode from 'vscode';

/**
 * opencode server connection, backported from srwebstudiobd/opencode-vscode
 * (MIT; packages/core connection handling + @opencode/client usage):
 * discover the shared local service, or ensure it via `opencode serve`,
 * then drive list/history through the official SDK instead of raw SQLite.
 */

export interface OpencodeServer {
  client: any;
  url: string;
  version?: string;
}

let cached: { server: OpencodeServer; at: number } | null = null;
const CACHE_MS = 30_000;

function timeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p.finally(() => { if (timer) clearTimeout(timer); }), t]);
}

async function loadSdk(): Promise<any> {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const importer = new Function('m', 'return import(m);') as (m: string) => Promise<any>;
  return importer('@opencode/client');
}

function findOpencodeCli(): Promise<string> {
  return new Promise((resolve) => {
    const { execFile } = require('node:child_process') as typeof import('node:child_process');
    const probe = process.platform === 'win32' ? 'where' : 'which';
    execFile(probe, ['opencode'], { timeout: 8000 }, (err: any, stdout: any) => {
      if (err) return resolve('');
      resolve(String(stdout || '').split(/\r?\n/).map((s: string) => s.trim()).filter(Boolean)[0] ?? '');
    });
  });
}

/** Discover (or start, when the CLI exists) the shared opencode service. Never throws. */
export async function connectOpencodeServer(output: vscode.OutputChannel, opts?: { start?: boolean }): Promise<{ server?: OpencodeServer; reason?: string }> {
  if (cached && Date.now() - cached.at < CACHE_MS) return { server: cached.server };
  try {
    const sdk = await loadSdk();
    const svc = await import('@opencode/client/service');
    const Service = (svc as any).Service ?? svc;
    const discovered = await timeout(Promise.resolve().then(() => Service.discover()), 10000, 'service discovery');
    if (discovered?.url) {
      const server = await buildClient(sdk, discovered.url, output);
      if (server) {
        cached = { server, at: Date.now() };
        return { server };
      }
    }
    if (opts?.start === false) return { reason: 'no running opencode service found' };
    const cli = await findOpencodeCli();
    if (!cli) return { reason: 'no running opencode service and no opencode CLI on PATH (install opencode or start `opencode serve`)' };
    output.appendLine(`[opencode] no shared service; ensuring via ${cli} serve --service (shared, never stopped by this extension)`);
    const endpoint: any = await timeout(Service.ensure({ command: [cli, 'serve', '--service'] }), 45000, 'opencode serve startup');
    const url = endpoint?.url ?? endpoint;
    if (!url || typeof url !== 'string') return { reason: 'opencode serve did not report an endpoint' };
    const server = await buildClient(sdk, url, output);
    if (!server) return { reason: `service at ${url} did not answer` };
    cached = { server, at: Date.now() };
    return { server };
  } catch (e) {
    return { reason: `opencode service connection failed: ${(e as Error).message}` };
  }
}

async function buildClient(sdk: any, url: string, output: vscode.OutputChannel): Promise<OpencodeServer | undefined> {
  try {
    const { headers } = await import('@opencode/client/service');
    const heads = typeof headers === 'function' ? await Promise.resolve().then(() => headers({ url })).catch(() => undefined) : undefined;
    const make = (sdk as any).OpenCode?.make ?? (sdk as any).make ?? (sdk as any).default?.make;
    if (typeof make !== 'function') {
      output.appendLine('[opencode] SDK has no OpenCode.make; skipping server transport');
      return undefined;
    }
    const client = make({ baseUrl: url, ...(heads ? { headers: heads } : {}) });
    // Verify with a cheap call; accept anything that answers.
    try {
      const info = await timeout(Promise.resolve().then(() => client.server?.info?.()), 8000, 'server info');
      const version = (info as any)?.version ?? (info as any)?.appVersion;
      output.appendLine(`[opencode] connected: ${url}${version ? ` (v${version})` : ''}`);
      return { client, url, version };
    } catch {
      await timeout(Promise.resolve().then(() => client.session?.list?.({ limit: 1 })), 8000, 'session list probe');
      output.appendLine(`[opencode] connected: ${url} (probe ok)`);
      return { client, url };
    }
  } catch (e) {
    output.appendLine(`[opencode] server at ${url} unreachable: ${(e as Error).message}`);
    return undefined;
  }
}

export function dropOpencodeServerCache(): void {
  cached = null;
}
