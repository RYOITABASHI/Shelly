/** Temporary Tailcat sessions. Caller input is shell-quoted; CLI output never goes to logs. */
export type TailcatPhase = 'starting' | 'waiting' | 'transferring' | 'stopping' | 'complete' | 'stopped' | 'expired' | 'error';
export interface TailcatStatus {
  id: string;
  mode: 'send' | 'receive';
  phase: TailcatPhase;
  bytes: number;
  total: number;
  expiresAt: number;
  address?: string;
  file?: string;
  directory?: string;
  error?: string;
}
export type TailcatExec = (command: string, timeoutMs?: number) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
export const isTailcatActive = (status: TailcatStatus | null) => !!status && ['starting', 'waiting', 'transferring', 'stopping'].includes(status.phase);
export const validTailcatAddress = (value: string) => /^tc[A-Za-z0-9_-]{20,4096}$/.test(value);
const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";

export class TailcatTransferClient {
  private session: TailcatStatus | null = null;
  private cancelled = false;
  private starting = false;
  constructor(private exec: TailcatExec) {}
  private async call(action: string, value?: string): Promise<any> {
    // execCommand's environment has no SHELLY_LIB_DIR (only the bashrc does);
    // its LD_LIBRARY_PATH is exactly the app lib dir. Run node the way the
    // helper itself does on Android, through linker64.
    const result = await this.exec(`SHELLY_LIB_DIR="$LD_LIBRARY_PATH" /system/bin/linker64 "$LD_LIBRARY_PATH/node" "$HOME/.shelly-tailcat.js" ${quote(action)}${value === undefined ? '' : ' ' + quote(value)}`, 15000);
    if (result.exitCode !== 0) throw new Error('tailcat-unavailable');
    let data;
    try { data = JSON.parse(result.stdout.trim()); } catch { throw new Error('tailcat-unavailable'); }
    if (data.error && !data.id) throw new Error('tailcat-unavailable');
    return data;
  }
  async available(): Promise<boolean> {
    try { return (await this.call('available')).available === true; } catch { return false; }
  }
  /** `name` is what the receiver saves; the picker's cache copy has a random name. */
  async start(mode: 'receive' | 'send', source?: string, address?: string, name?: string): Promise<TailcatStatus> {
    if (this.starting || isTailcatActive(this.session)) throw new Error('transfer-busy');
    if (mode === 'send' && (!source || !address || !validTailcatAddress(address))) throw new Error('invalid-request');
    this.starting = true;
    this.cancelled = false;
    try {
      this.session = await this.call('start', JSON.stringify(mode === 'send' ? { mode, source, address, name } : { mode }));
      if (this.cancelled) this.session = await this.call('stop', this.session!.id);
      return this.session!;
    } finally { this.starting = false; }
  }
  async refresh(): Promise<TailcatStatus | null> {
    const id = this.session?.id;
    if (!id) return null;
    const next = await this.call('status', id);
    // Do not restore a credential after close/stop raced with an in-flight poll.
    if (this.session?.id === id) this.session = this.cancelled ? { ...next, address: undefined } : next;
    return this.session;
  }
  async stop(): Promise<TailcatStatus | null> {
    this.cancelled = true;
    if (this.session && isTailcatActive(this.session)) this.session = await this.call('stop', this.session.id);
    return this.session ? { ...this.session, address: undefined } : null;
  }
}
