import { Injectable, Logger } from '@nestjs/common';
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { loadConfig } from '../config/configuration';
import { substituteCredentialPaths } from '../targets/backend-registry';
import { sanitizedChildEnv } from '../common/child-env';
import { CheckInfo, RunStats, ResticOptions } from '../database/database.types';
import {
  BackupResult,
  ForgetResult,
  LogCallback,
  ProgressCallback,
  ResticContext,
  ResticLsEntry,
  ResticSnapshot,
  ResticStats,
} from './restic.types';

interface RunOptions {
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  signal?: AbortSignal;
  /**
   * Keep the whole stdout in `RunOutcome.stdout`. Defaults to true only for
   * commands without `onStdoutLine`; a streaming command keeps just a tail.
   */
  collectStdout?: boolean;
}

/** How much of a streaming command's stdout and of any stderr is kept. */
export const OUTPUT_TAIL_BYTES = 64 * 1024;

/** A partial (newline-less) line longer than this is cut, never buffered on. */
const MAX_PARTIAL_LINE = 1024 * 1024;

function capPartialLine(buf: string): string {
  return buf.length > MAX_PARTIAL_LINE ? buf.slice(-MAX_PARTIAL_LINE) : buf;
}

class FullBuffer {
  private text = '';
  append(chunk: string): void {
    this.text += chunk;
  }
  toString(): string {
    return this.text;
  }
}

/**
 * Keeps only the last `limit` characters written to it (a ring buffer in
 * effect). Trimming happens once the text reaches twice the limit, so appends
 * stay cheap. The result notes how much was dropped.
 */
export class TailBuffer {
  private text = '';
  private dropped = 0;
  constructor(private readonly limit: number) {}
  append(chunk: string): void {
    this.text += chunk;
    if (this.text.length > this.limit * 2) this.trim();
  }
  private trim(): void {
    const cut = this.text.length - this.limit;
    if (cut > 0) {
      this.dropped += cut;
      this.text = this.text.slice(cut);
    }
  }
  toString(): string {
    this.trim();
    return this.dropped > 0
      ? `… ${this.dropped} bytes truncated …\n${this.text}`
      : this.text;
  }
}

/**
 * Exit code with which restic (>= 0.17) reports that the repository does not
 * exist. Only this code may lead to `restic init`; any other failure of
 * `cat config` (wrong password, lock, network, permissions) must surface.
 */
export const RESTIC_EXIT_REPO_NOT_FOUND = 10;

/** Why a backup refuses to re-create a repository that already held data. */
export function repositoryMissingMessage(repository: string): string {
  return `Repository not found at ${repository} — is the target mounted and reachable? Amber does not re-create a repository that already held backups.`;
}

const DIAL_ERROR =
  /dial (?:tcp|udp)[46]? ([^\s:]+(?::\d+)?|\[[^\]]+\](?::\d+)?): (?:connect: )?([^"(\n]+?)(?:\s*\(|"|$)/m;
const LOOKUP_ERROR = /lookup ([^\s:]+)(?: on \S+)?: (no such host|server misbehaving|i\/o timeout)/;

/**
 * Recognises restic failing to connect to its backend (rest, s3, sftp, …)
 * and returns the address and the network error. Mirrors the agent's
 * `unreachableBackend`.
 */
export function unreachableBackend(
  stderr: string,
): { address: string; reason: string } | null {
  const dial = DIAL_ERROR.exec(stderr);
  if (dial) return { address: dial[1], reason: dial[2].trim() };
  const lookup = LOOKUP_ERROR.exec(stderr);
  if (lookup) return { address: lookup[1], reason: lookup[2] };
  return null;
}

/**
 * Describes a failed `restic cat config`. An unreachable backend is named as
 * such, with restic's fatal line rather than its whole retry log.
 */
export function describeOpenFailure(code: number, stderr: string): string {
  const text = stderr.trim();
  const net = unreachableBackend(text);
  if (net) {
    const fatal =
      text
        .split('\n')
        .filter((l) => l.startsWith('Fatal:'))
        .join(' ')
        .replace(/^Fatal:\s*/, '') || text.split('\n').pop();
    return `cannot reach the repository server ${net.address} (${net.reason}): check the network or VPN between this host and the target. restic: ${fatal}`;
  }
  return `restic cat config failed (exit ${code}): ${text || 'no output'}`;
}

interface RunOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Redacts credentials embedded in a URL's userinfo (e.g. the REST backend's
 * `rest:https://user:pass@host/…`). restic echoes the repository URL in error
 * messages, which are surfaced to API clients and stored in run logs, so this
 * runs over everything restic emits.
 */
export function scrubSecretsInText(text: string): string {
  return text.replace(
    /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi,
    (_m, scheme: string) => `${scheme}***:***@`,
  );
}

/** `restic check` arguments for an integrity check level (mirrored by the agent). */
export function checkArgs(info: Pick<CheckInfo, 'level' | 'part' | 'parts'>): string[] {
  if (info.level === 'full') return ['check', '--read-data'];
  if (info.level === 'rotating' && info.part && info.parts) {
    return ['check', `--read-data-subset=${info.part}/${info.parts}`];
  }
  return ['check'];
}

/**
 * Whether a failed `restic check` reported damage, as opposed to not being
 * able to check at all. restic ends a check that found errors with
 * "Fatal: repository contains errors" (stable across versions).
 */
export function isDamagedCheckOutput(output: string): boolean {
  return /repository contains errors/i.test(output);
}

/** A numeric field of restic's JSON output; absent (omitted when 0) reads as 0. */
function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

/**
 * Low-level restic process executor. Prepares the environment (repository,
 * password, backend credentials, temp credential files), streams JSON output,
 * and cleans up transient secrets afterwards. Used for local runs; the agent
 * mirrors this logic on remote hosts.
 */
@Injectable()
export class ResticService {
  private readonly logger = new Logger(ResticService.name);
  private readonly binary = loadConfig().resticBinary;
  private readonly cacheDir = loadConfig().resticCacheDir;

  /** Prepares env + credential files, runs restic, guarantees cleanup. */
  private async run(
    ctx: ResticContext,
    args: string[],
    opts: RunOptions = {},
  ): Promise<RunOutcome> {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'amber-restic-'));
    const env: NodeJS.ProcessEnv = {
      ...sanitizedChildEnv(),
      RESTIC_REPOSITORY: ctx.repository,
      RESTIC_PASSWORD: ctx.password,
      RESTIC_CACHE_DIR: this.cacheDir,
      // One JSON status line per second is plenty for the live progress and
      // keeps CPU and log volume down (restic's default is ~60 per second).
      RESTIC_PROGRESS_FPS: '1',
      ...ctx.env,
    };

    try {
      const credentialPaths: Record<string, string> = {};
      for (const file of ctx.credentialFiles) {
        const fp = path.join(workDir, file.filename);
        await fs.writeFile(fp, file.content, { mode: 0o600 });
        credentialPaths[file.filename] = fp;
        // Files referenced only by path (e.g. an SSH key) carry no env var.
        if (file.envVar) env[file.envVar] = fp;
      }
      await fs.mkdir(this.cacheDir, { recursive: true }).catch(() => undefined);

      // Global options (e.g. sftp.command) must precede the subcommand.
      const extraArgs = substituteCredentialPaths(
        ctx.extraArgs ?? [],
        credentialPaths,
      );
      return await this.spawn([...extraArgs, ...args], env, opts);
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private spawn(
    args: string[],
    env: NodeJS.ProcessEnv,
    opts: RunOptions,
  ): Promise<RunOutcome> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary, args, { env });
      // A streaming command (backup, restore, ls, check, prune) hands every
      // stdout line to its callback: keeping the full text as well would grow
      // without bound over a long backup (restic emits status lines
      // continuously) until the string exceeds V8's limit and the process
      // dies. So streaming commands keep only a bounded tail; commands that
      // parse the whole output (snapshots, stats, forget) collect it in full.
      const collectStdout = opts.collectStdout ?? !opts.onStdoutLine;
      const stdout = collectStdout
        ? new FullBuffer()
        : new TailBuffer(OUTPUT_TAIL_BYTES);
      const stderr = new TailBuffer(OUTPUT_TAIL_BYTES);
      let stdoutBuf = '';
      let stderrBuf = '';

      if (opts.signal) {
        const kill = () => child.kill('SIGTERM');
        if (opts.signal.aborted) kill();
        else opts.signal.addEventListener('abort', kill, { once: true });
      }

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stdout.append(text);
        if (!opts.onStdoutLine) return;
        stdoutBuf += text;
        let idx: number;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line.trim()) opts.onStdoutLine(line);
        }
        stdoutBuf = capPartialLine(stdoutBuf);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        // Scrub credentials before they reach logs, thrown errors or API clients.
        const text = scrubSecretsInText(chunk.toString());
        stderr.append(text);
        if (!opts.onStderrLine) return;
        stderrBuf += text;
        let idx: number;
        while ((idx = stderrBuf.indexOf('\n')) >= 0) {
          const line = stderrBuf.slice(0, idx);
          stderrBuf = stderrBuf.slice(idx + 1);
          if (line.trim()) opts.onStderrLine(line);
        }
        stderrBuf = capPartialLine(stderrBuf);
      });
      child.on('error', reject);
      child.on('close', (code) => {
        // A last line without a trailing newline still counts.
        if (stdoutBuf.trim()) opts.onStdoutLine?.(stdoutBuf);
        if (stderrBuf.trim()) opts.onStderrLine?.(stderrBuf);
        resolve({
          code: code ?? -1,
          stdout: stdout.toString(),
          stderr: stderr.toString(),
        });
      });
    });
  }

  // --- High-level operations ------------------------------------------------

  /**
   * Validates repository reachability; initializes it when restic reports
   * that it does not exist (exit 10). Any other failure is reported as is —
   * a wrong password or an unreachable backend must not lead to `init`.
   */
  async testConnection(
    ctx: ResticContext,
  ): Promise<{ ok: boolean; initialized: boolean; message: string }> {
    const cat = await this.run(ctx, ['cat', 'config', '--json']);
    if (cat.code === 0) {
      return { ok: true, initialized: false, message: 'Repository reachable' };
    }
    if (cat.code !== RESTIC_EXIT_REPO_NOT_FOUND) {
      return {
        ok: false,
        initialized: false,
        message: unreachableBackend(cat.stderr)
          ? describeOpenFailure(cat.code, cat.stderr)
          : cat.stderr.trim() || `restic cat config exited ${cat.code}`,
      };
    }
    const init = await this.run(ctx, ['init', '--json']);
    if (init.code === 0) {
      return {
        ok: true,
        initialized: true,
        message: 'Repository initialized',
      };
    }
    return {
      ok: false,
      initialized: false,
      message: (init.stderr || cat.stderr || 'unknown error').trim(),
    };
  }

  /**
   * Makes sure the repository exists before a backup. `restic init` runs only
   * when `cat config` exits 10 ("repository does not exist") and the server
   * has never seen this repository exist (`repoInitialized`): a repository
   * that held backups and is now missing is almost always an unmounted or
   * unreachable target, and initialising a fresh one there would silently
   * divert the backups. stderr of both commands goes to `onLog`.
   * Resolves with whether it initialised the repository.
   */
  async ensureInitialized(
    ctx: ResticContext,
    opts: { repoInitialized?: boolean; onLog?: LogCallback } = {},
  ): Promise<{ initialized: boolean }> {
    const cat = await this.run(ctx, ['cat', 'config'], {
      collectStdout: false,
      onStderrLine: (line) => opts.onLog?.(`[cat config] ${line}`),
    });
    if (cat.code === 0) return { initialized: false };
    if (cat.code !== RESTIC_EXIT_REPO_NOT_FOUND) {
      throw new Error(describeOpenFailure(cat.code, cat.stderr));
    }
    if (opts.repoInitialized === true) {
      throw new Error(repositoryMissingMessage(ctx.repository));
    }
    opts.onLog?.('[init] repository does not exist yet - initializing');
    const init = await this.run(ctx, ['init'], {
      onStdoutLine: (line) => opts.onLog?.(`[init] ${scrubSecretsInText(line)}`),
      onStderrLine: (line) => opts.onLog?.(`[init] ${line}`),
    });
    if (init.code !== 0) {
      throw new Error(`restic init failed: ${init.stderr.trim()}`);
    }
    return { initialized: true };
  }

  async snapshots(
    ctx: ResticContext,
    filters: { host?: string; tags?: string[]; paths?: string[] } = {},
  ): Promise<ResticSnapshot[]> {
    // Read-only listings skip the repository lock, so browsing keeps working
    // while a check or prune holds the exclusive one.
    const args = ['snapshots', '--json', '--no-lock'];
    if (filters.host) args.push('--host', filters.host);
    for (const tag of filters.tags ?? []) args.push('--tag', tag);
    for (const p of filters.paths ?? []) args.push('--path', p);
    const res = await this.run(ctx, args);
    if (res.code !== 0) throw new Error(res.stderr.trim() || 'snapshots failed');
    return JSON.parse(res.stdout || '[]') as ResticSnapshot[];
  }

  /**
   * Repository storage stats. `raw-data` mode reports the deduplicated,
   * compressed size actually stored — the repository's real footprint.
   */
  async stats(ctx: ResticContext): Promise<ResticStats> {
    const res = await this.run(ctx, ['stats', '--json', '--no-lock', '--mode', 'raw-data']);
    if (res.code !== 0) throw new Error(res.stderr.trim() || 'stats failed');
    return JSON.parse(res.stdout || '{}') as ResticStats;
  }

  async ls(
    ctx: ResticContext,
    snapshotId: string,
    dir?: string,
  ): Promise<ResticLsEntry[]> {
    // Without a positional directory, `restic ls` lists the whole tree
    // recursively — which makes the browser render every file and folder flat.
    // Passing a directory (defaulting to the snapshot root '/') and omitting
    // --recursive limits the output to that directory's immediate children.
    const target = dir && dir !== '' ? dir : '/';
    // `--` terminates option parsing so a snapshot id / path beginning with `-`
    // cannot be smuggled in as a restic flag (e.g. --password-command=…).
    const args = ['ls', '--json', '--no-lock', '--', snapshotId, target];
    const entries: ResticLsEntry[] = [];
    const res = await this.run(ctx, args, {
      onStdoutLine: (line) => {
        try {
          const obj = JSON.parse(line);
          if (obj.struct_type === 'node' || obj.name) {
            // restic emits a node for the listed directory itself; skip it.
            if (obj.path && obj.path !== target) {
              entries.push({
                name: obj.name,
                type: obj.type,
                path: obj.path,
                size: obj.size,
                mtime: obj.mtime,
              });
            }
          }
        } catch {
          /* non-JSON line */
        }
      },
    });
    if (res.code !== 0) throw new Error(res.stderr.trim() || 'ls failed');
    return entries;
  }

  async backup(
    ctx: ResticContext,
    paths: string[],
    options: ResticOptions,
    hooks: { onProgress?: ProgressCallback; onLog?: LogCallback } = {},
    signal?: AbortSignal,
  ): Promise<BackupResult> {
    const args = ['backup', '--json'];
    for (const tag of options.tags ?? []) args.push('--tag', tag);
    for (const ex of options.exclude ?? []) args.push('--exclude', ex);
    for (const ex of options.iexclude ?? []) args.push('--iexclude', ex);
    for (const ef of options.excludeFile ?? []) args.push('--exclude-file', ef);
    if (options.oneFileSystem) args.push('--one-file-system');
    if (options.excludeCaches) args.push('--exclude-caches');
    if (options.excludeLargerThan)
      args.push('--exclude-larger-than', options.excludeLargerThan);
    if (options.compression) args.push('--compression', options.compression);
    if (options.readConcurrency)
      args.push('--read-concurrency', String(options.readConcurrency));
    // `--` terminates option parsing: a source path beginning with `-` is then
    // treated as a path, never as a restic flag (e.g. --password-command=…).
    args.push('--', ...paths);

    let stats: RunStats = {};
    let snapshotId: string | null = null;

    // Enforce the job's optional time limit: abort the restic process when it
    // is exceeded, so a hung backend cannot hold a run (and its slot) forever.
    // Combined with any cancellation signal the caller passed.
    const limit = options.timeLimitSeconds;
    const effectiveSignal =
      limit && limit > 0
        ? signal
          ? AbortSignal.any([signal, AbortSignal.timeout(limit * 1000)])
          : AbortSignal.timeout(limit * 1000)
        : signal;

    const res = await this.run(ctx, args, {
      signal: effectiveSignal,
      onStdoutLine: (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.message_type === 'status') {
            // Forward live progress (percentage + bytes/files done vs total) so
            // the UI can show it while the backup runs.
            stats = {
              ...stats,
              percentDone: msg.percent_done,
              bytesDone: msg.bytes_done,
              totalBytes: msg.total_bytes,
              filesDone: msg.files_done,
              totalFiles: msg.total_files,
            };
            hooks.onProgress?.(stats);
          } else if (msg.message_type === 'summary') {
            stats = {
              filesNew: msg.files_new,
              filesChanged: msg.files_changed,
              filesUnmodified: msg.files_unmodified,
              dirsNew: msg.dirs_new,
              dataAdded: msg.data_added,
              totalBytesProcessed: msg.total_bytes_processed,
              totalFilesProcessed: msg.total_files_processed,
              totalDuration: msg.total_duration,
              percentDone: 1,
            };
            snapshotId = msg.snapshot_id ?? null;
            hooks.onProgress?.(stats);
          }
        } catch {
          hooks.onLog?.(scrubSecretsInText(line));
        }
      },
      onStderrLine: (line) => hooks.onLog?.(line),
    });

    // restic returns 3 for "some files could not be read" — still a snapshot.
    if (res.code !== 0 && res.code !== 3) {
      throw new Error(res.stderr.trim() || `restic backup exited ${res.code}`);
    }
    return { snapshotId, stats };
  }

  async forget(
    ctx: ResticContext,
    retention: NonNullable<ResticOptions['retention']>,
    hooks: { onLog?: LogCallback } = {},
  ): Promise<ForgetResult> {
    const args = ['forget', '--json'];
    const map: Record<string, number | undefined> = {
      '--keep-last': retention.keepLast,
      '--keep-hourly': retention.keepHourly,
      '--keep-daily': retention.keepDaily,
      '--keep-weekly': retention.keepWeekly,
      '--keep-monthly': retention.keepMonthly,
      '--keep-yearly': retention.keepYearly,
    };
    for (const [flag, value] of Object.entries(map)) {
      if (value != null) args.push(flag, String(value));
    }
    if (retention.keepWithin) args.push('--keep-within', retention.keepWithin);
    for (const tag of retention.keepTags ?? []) args.push('--keep-tag', tag);
    if (retention.prune) args.push('--prune');

    const res = await this.run(ctx, args, {
      onStderrLine: (line) => hooks.onLog?.(line),
    });
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || 'restic forget failed');
    }
    let raw: unknown = [];
    try {
      raw = JSON.parse(res.stdout || '[]');
    } catch {
      /* ignore */
    }
    let removed = 0;
    if (Array.isArray(raw)) {
      for (const g of raw as Array<{ remove?: unknown[] }>) {
        removed += g.remove?.length ?? 0;
      }
    }
    return { removed, raw };
  }

  /**
   * Reclaims storage no longer referenced by any snapshot (`restic prune`).
   * Slow and takes an exclusive repository lock; progress and summary lines
   * are streamed to `onLog`.
   */
  async prune(
    ctx: ResticContext,
    hooks: { onLog?: LogCallback; signal?: AbortSignal } = {},
  ): Promise<void> {
    const res = await this.run(ctx, ['prune'], {
      onStdoutLine: (line) => hooks.onLog?.(scrubSecretsInText(line)),
      onStderrLine: (line) => hooks.onLog?.(line),
      signal: hooks.signal,
    });
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `restic prune exited ${res.code}`);
    }
  }

  /**
   * Verifies the repository (`restic check`). Resolves with `damaged: true`
   * when restic found integrity errors; rejects when the check could not run
   * to a verdict (lock held, backend unreachable, wrong password…). Checks
   * take an exclusive repository lock in current restic versions.
   */
  async check(
    ctx: ResticContext,
    info: Pick<CheckInfo, 'level' | 'part' | 'parts'>,
    hooks: { onLog?: LogCallback; signal?: AbortSignal } = {},
  ): Promise<{ damaged: boolean }> {
    const res = await this.run(ctx, checkArgs(info), {
      onStdoutLine: (line) => hooks.onLog?.(scrubSecretsInText(line)),
      onStderrLine: (line) => hooks.onLog?.(line),
      signal: hooks.signal,
    });
    if (res.code === 0) return { damaged: false };
    if (isDamagedCheckOutput(`${res.stdout}\n${res.stderr}`)) {
      return { damaged: true };
    }
    throw new Error(res.stderr.trim() || `restic check exited ${res.code}`);
  }

  /**
   * Deletes specific snapshots by id (`restic forget <id...>`). With `prune`,
   * the freed data is repacked and removed from the backend immediately;
   * otherwise storage is only reclaimed by a later prune.
   */
  async forgetSnapshots(
    ctx: ResticContext,
    snapshotIds: string[],
    prune = false,
    hooks: { onLog?: LogCallback } = {},
  ): Promise<ForgetResult> {
    if (snapshotIds.length === 0) return { removed: 0, raw: [] };
    const args = ['forget', '--json'];
    if (prune) args.push('--prune');
    // `--` terminates option parsing so a snapshot id beginning with `-` cannot
    // be interpreted as a restic flag.
    args.push('--', ...snapshotIds);
    const res = await this.run(ctx, args, {
      onStderrLine: (line) => hooks.onLog?.(line),
    });
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || 'restic forget failed');
    }
    let raw: unknown = [];
    try {
      raw = JSON.parse(res.stdout || '[]');
    } catch {
      /* ignore non-JSON output */
    }
    return { removed: snapshotIds.length, raw };
  }

  async restore(
    ctx: ResticContext,
    snapshotId: string,
    target: string,
    options: {
      include?: string[];
      exclude?: string[];
      overwrite?: string;
      verify?: boolean;
      delete?: boolean;
      dryRun?: boolean;
    },
    hooks: { onProgress?: ProgressCallback; onLog?: LogCallback } = {},
    signal?: AbortSignal,
  ): Promise<RunStats> {
    const args = ['restore', '--json', '--target', target];
    for (const inc of options.include ?? []) args.push('--include', inc);
    for (const ex of options.exclude ?? []) args.push('--exclude', ex);
    if (options.overwrite) args.push('--overwrite', options.overwrite);
    if (options.verify) args.push('--verify');
    if (options.delete) args.push('--delete');
    if (options.dryRun) args.push('--dry-run');
    // `--` terminates option parsing so a snapshot id beginning with `-` cannot
    // be interpreted as a restic flag.
    args.push('--', snapshotId);

    let stats: RunStats = {};
    const res = await this.run(ctx, args, {
      signal,
      onStdoutLine: (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.message_type === 'status') {
            // Skipped files (unchanged under --overwrite if-changed) count as
            // done, or the progress would stop short of 100 %.
            stats = {
              ...stats,
              percentDone: msg.percent_done,
              bytesDone: num(msg.bytes_restored) + num(msg.bytes_skipped),
              totalBytes: msg.total_bytes,
              filesDone: num(msg.files_restored) + num(msg.files_skipped),
              totalFiles: msg.total_files,
            };
            hooks.onProgress?.(stats);
          } else if (msg.message_type === 'summary') {
            stats = {
              totalFilesProcessed: msg.total_files,
              totalBytesProcessed: msg.total_bytes,
              percentDone: 1,
              bytesDone: msg.total_bytes,
              totalBytes: msg.total_bytes,
              filesDone: msg.total_files,
              totalFiles: msg.total_files,
            };
            hooks.onProgress?.(stats);
          }
        } catch {
          hooks.onLog?.(scrubSecretsInText(line));
        }
      },
      onStderrLine: (line) => hooks.onLog?.(line),
    });
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `restic restore exited ${res.code}`);
    }
    return stats;
  }

  async version(): Promise<string> {
    try {
      const res = await this.spawn(['version'], sanitizedChildEnv(), {});
      const match = res.stdout.match(/restic\s+([\d.]+)/);
      return match ? match[1] : res.stdout.trim();
    } catch {
      return 'unknown';
    }
  }
}
