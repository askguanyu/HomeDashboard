/**
 * Server-machine load: CPU from os.cpus() counter deltas, GPU from nvidia-smi.
 *
 * Windows has no load average (os.loadavg() is always [0,0,0] there), so CPU
 * utilization comes from the cumulative per-core times each core reports:
 * 100 * (1 - dIdle / dTotal) over the window since the previous snapshot. Those
 * counters are monotonic since boot, so the very first call has no window to
 * diff against and reports null until one sample interval has elapsed.
 *
 * A background sampler owns both readings so an /api/system poll never blocks:
 * spawning nvidia-smi costs ~0.2-0.5 s on Windows, which is longer than the
 * widget's whole refresh. The last good GPU read is kept (with stale=true past
 * STALE_MS) so a driver hiccup dims the widget instead of blanking it, matching
 * how quotes.ts and the weather cache behave.
 *
 * A failing probe is therefore never a reason to stop probing. nvidia-smi fails
 * routinely while the display driver wakes up (three consecutive >timeout reads
 * in a 15 s window used to disable the GPU row for the rest of the server's
 * life), so failures widen the interval instead of ending it, and only a missing
 * binary hides the row - also temporarily, since a driver install or a PATH fix
 * must heal without a restart.
 */

import { execFile, type ExecFileException } from 'node:child_process';
import os from 'node:os';

export interface SystemPayload {
  /** busy % of all cores averaged, null before the first sample window closes */
  cpuPct: number | null;
  /** busy % of the busiest GPU, null when this box has no readable NVIDIA GPU */
  gpuPct: number | null;
  /** the busier of the two: one number for "is this machine working" */
  combinedPct: number | null;
  gpuName: string | null;
  /** false only while nvidia-smi itself is missing; the widget then drops the GPU row */
  gpuSupported: boolean;
  /** last successful sample of the sources that are expected to answer */
  sampledAt: number | null;
  /** older than STALE_MS, or the sampler never produced a reading */
  stale: boolean;
  /** combined % per sample, oldest first, newest last; ~HISTORY_LEN*SAMPLE_MS of trend */
  history: number[];
}

const SAMPLE_MS = 5_000; // widget cadence; also the CPU delta window
const STALE_MS = 30_000; // one missed poll chain still looks live, two do not
/* nvidia-smi has to wake the display driver, and the first call after the monitor has
   been off routinely needs seconds; a budget tighter than that reads as "no GPU here". */
const GPU_TIMEOUT_MS = 8_000;
const GPU_RETRY_MIN_MS = SAMPLE_MS; // interval right after the first failure
const GPU_RETRY_MAX_MS = 60_000; // a persistently sick driver is probed, not hammered
const GPU_ABSENT_PROBE_MS = 10 * 60_000; // cadence once nothing answers the name at all
const GPU_ABSENT_AFTER = 3; // ~30 s of ENOENT to hide the row, then re-probe on the slow cadence
const GPU_LOG_EVERY = 20; // re-print a still-failing probe so the cause survives no restart
const HISTORY_LEN = 120; // 120 x 5 s = 10 minutes of trend behind the sparkline

const GPU_QUERY = ['--query-gpu=utilization.gpu,memory.used,memory.total,name', '--format=csv,noheader,nounits'];

interface GpuRow {
  util: number;
  name: string;
}

/** A probe failure that carries whether the binary itself is missing (the only case
 *  that justifies hiding the GPU row) rather than merely answering badly. */
interface GpuProbeError extends ExecFileException {
  absent?: boolean;
}

let cpuPct: number | null = null;
let gpuPct: number | null = null;
let gpuName: string | null = null;
let gpuSupported = true;
let prevCpu: { idle: number; total: number } | null = null;
let gpuFailures = 0;
let gpuError: string | null = null;
let gpuBin = 'nvidia-smi';
let gpuRetryMs = GPU_RETRY_MIN_MS; // probe interval while failing; resets on a good read
let gpuNextAt = 0; // next probe due; 0 means the next tick
let gpuProbing = false; // one probe at a time: a slow one must not stack child processes
/* Per-source timestamps: one shared "last sample" would let a live CPU counter mask a
   GPU that stopped answering, and the widget would print a stale percentage as if live. */
let cpuAt: number | null = null;
let gpuAt: number | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
const history: number[] = [];

/** Sum the cumulative jiffies every core reports since boot. */
function cpuTotals(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

function sampleCpu(): void {
  const now = cpuTotals();
  if (prevCpu) {
    const dTotal = now.total - prevCpu.total;
    const dIdle = now.idle - prevCpu.idle;
    // Counter reset (sleep/hibernate, or a counter wrap) reads as a non-positive
    // window: keep the previous number rather than publishing 0% or NaN.
    if (dTotal > 0) cpuPct = clampPct(100 * (1 - dIdle / dTotal));
  }
  prevCpu = now;
}

function isStale(at: number | null, graceMs = 0): boolean {
  return at == null || Date.now() - at > STALE_MS + graceMs;
}

function latest(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

function clampPct(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
}

/** First meaningful line of nvidia-smi output, for error text. */
function firstLine(text: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length && !line.startsWith('Command failed')) return line;
  }
  return '';
}

/** Why the probe failed, in terms worth reading: driver errors land on stderr, a hung
 *  probe carries the kill signal, and "Command failed: nvidia-smi" alone explains nothing. */
function gpuFailureMessage(err: GpuProbeError, stdout: string, stderr: string): string {
  if (err.code === 'ENOENT') return `${gpuBin} not found`;
  if (err.killed || err.signal) return `no answer in ${GPU_TIMEOUT_MS} ms${err.signal ? ` (${err.signal})` : ''}`;
  return firstLine(`${stderr}\n${stdout}`) || String(err.message || err);
}

/** Parse nvidia-smi's CSV: one "util, memUsed, memTotal, name" row per GPU. */
export function parseGpuCsv(out: string): GpuRow[] {
  const rows: GpuRow[] = [];
  for (const line of out.split(/\r?\n/)) {
    const f = line.split(',').map((s) => s.trim());
    if (f.length < 2) continue;
    const util = Number(f[0]);
    if (!Number.isFinite(util)) continue;
    rows.push({ util: clampPct(util), name: f[3] || f[2] || 'GPU' });
  }
  return rows;
}

function readGpu(): Promise<GpuRow[]> {
  return new Promise((resolve, reject) => {
    execFile(
      gpuBin,
      GPU_QUERY,
      {
        timeout: GPU_TIMEOUT_MS,
        windowsHide: true, // the display PC must never flash a console window
        encoding: 'utf8',
        maxBuffer: 1 << 16,
      },
      (err, stdout, stderr) => {
        if (err) {
          const fail = new Error(gpuFailureMessage(err, stdout, stderr)) as GpuProbeError;
          fail.absent = err.code === 'ENOENT'; // execFile types `code` as string|number|null
          reject(fail);
          return;
        }
        const rows = parseGpuCsv(stdout);
        if (rows.length) {
          resolve(rows);
          return;
        }
        // Exit 0 with nothing to read: say what it printed instead (an unusable driver
        // answers differently from a box with no GPU, and the debug endpoint shows this).
        reject(new Error(`no GPU row in output: ${firstLine(`${stderr}\n${stdout}`) || 'empty'}`));
      },
    );
  });
}

async function sampleGpu(): Promise<void> {
  try {
    const rows = await readGpu();
    const busiest = rows.reduce((a, b) => (b.util > a.util ? b : a));
    if (gpuFailures) console.log(`[system] ${gpuBin} answered again after ${gpuFailures} failed probe(s)`);
    gpuPct = busiest.util;
    gpuName = busiest.name;
    gpuFailures = 0;
    gpuError = null;
    gpuSupported = true;
    gpuRetryMs = GPU_RETRY_MIN_MS;
    gpuNextAt = 0; // a healthy GPU keeps the plain SAMPLE_MS cadence
    gpuAt = Date.now();
  } catch (err) {
    const e = err as GpuProbeError;
    gpuError = e?.message ?? String(err);
    gpuFailures += 1;
    // A box without nvidia-smi is decided fast, the way it always was; a box whose
    // driver is merely sick keeps the doubling ladder, and both keep probing.
    gpuRetryMs = e?.absent && gpuFailures >= GPU_ABSENT_AFTER ? GPU_ABSENT_PROBE_MS : Math.min(GPU_RETRY_MAX_MS, gpuRetryMs * 2);
    gpuNextAt = Date.now() + gpuRetryMs;
    const hidden = Boolean(e?.absent) && gpuFailures >= GPU_ABSENT_AFTER;
    if (hidden && gpuSupported) {
      console.warn(`[system] ${gpuBin} not found; hiding the GPU row, re-probing every ${GPU_ABSENT_PROBE_MS / 60_000} min`);
    } else if (gpuFailures === 1 || gpuFailures % GPU_LOG_EVERY === 0) {
      console.warn(`[system] ${gpuBin} probe failed (x${gpuFailures}): ${gpuError}; retry in ${Math.round(gpuRetryMs / 1000)}s`);
    }
    gpuSupported = !hidden;
  }
}

/** Start a probe if one is due and none is already in flight. */
function sampleGpuIfDue(): void {
  if (gpuProbing || Date.now() < gpuNextAt) return;
  gpuProbing = true;
  void sampleGpu().finally(() => {
    gpuProbing = false;
  });
}

function combinedNow(): number | null {
  const parts = [cpuPct, gpuSupported ? gpuPct : null].filter((n): n is number => n != null);
  return parts.length ? Math.max(...parts) : null;
}

function tick(): void {
  // Trend records what the widget showed over the interval that just closed, so the
  // newest point lines up with the number on screen rather than leading it by one poll.
  const last = combinedNow();
  if (last != null) {
    history.push(last);
    if (history.length > HISTORY_LEN) history.shift();
  }
  sampleCpu();
  if (cpuPct != null) cpuAt = Date.now();
  sampleGpuIfDue();
}

/** `bin` overrides the nvidia-smi name/path; used by the sampler's own checks. */
export function startSystemSampler(opts?: { bin?: string }): void {
  if (timer) return;
  if (opts?.bin) gpuBin = opts.bin;
  tick(); // baseline snapshot + first GPU read
  timer = setInterval(tick, SAMPLE_MS);
  timer.unref?.(); // never hold the process open on its own
}

export function getSystemLoad(): SystemPayload {
  return {
    cpuPct,
    gpuPct: gpuSupported ? gpuPct : null,
    combinedPct: combinedNow(),
    gpuName: gpuSupported ? gpuName : null,
    gpuSupported,
    sampledAt: latest(cpuAt, gpuAt),
    // The GPU poll may legitimately be waiting out its own backoff, so grace it by that
    // interval; otherwise a backed-off probe would dim the whole widget for nothing.
    stale: isStale(cpuAt) || (gpuSupported && isStale(gpuAt, gpuRetryMs)),
    history: history.slice(),
  };
}

/** Only for the debug endpoint and tests: why the GPU row went quiet. */
export function getSystemDebug(): {
  gpuError: string | null;
  gpuFailures: number;
  gpuBin: string;
  gpuRetryMs: number;
  gpuProbing: boolean;
  sampleMs: number;
  cpuAgeMs: number | null;
  gpuAgeMs: number | null;
} {
  const age = (t: number | null) => (t == null ? null : Date.now() - t);
  return { gpuError, gpuFailures, gpuBin, gpuRetryMs, gpuProbing, sampleMs: SAMPLE_MS, cpuAgeMs: age(cpuAt), gpuAgeMs: age(gpuAt) };
}
