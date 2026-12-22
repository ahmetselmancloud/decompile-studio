// REA Studio — Windows Job Object bellek tavanlı + kill-on-close worker çalıştırıcısı.
// Yalnızca bu modülün başlattığı alt analiz süreçlerini (Ghidra, Rizin vb.) sınırlar ve sonlandırır.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const MAX_TIMER_MS = 2_147_483_647;
const OOM_EXIT_CODES = new Set([0xc0000017, 0xc000012d]);
const OOM_TEXT = "OutOfMemoryError";

// Windows PowerShell 5.1 C# 5 Job Object host: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000) | JOB_OBJECT_LIMIT_JOB_MEMORY (0x0200).
const HOST_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  try { [Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class ReaJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters {
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public BasicLimits Basic;
    public IoCounters Io;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, uint length);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  static Thread Pump(Stream source, Stream target) {
    Thread thread = new Thread(delegate() {
      try {
        byte[] buffer = new byte[8192];
        int read;
        while ((read = source.Read(buffer, 0, buffer.Length)) > 0) {
          target.Write(buffer, 0, read);
          target.Flush();
        }
      } catch (Exception) { }
    });
    thread.IsBackground = true;
    thread.Start();
    return thread;
  }

  public static int Run(string file, string arguments, string cwd, long memoryMb, string marker, string modulePath) {
    // Handle stays open until host exits so KILL_ON_JOB_CLOSE reaps the entire process tree.
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();

    ExtendedLimits limits = new ExtendedLimits();
    limits.Basic.LimitFlags = 0x2000 | 0x0200;
    limits.JobMemoryLimit = new UIntPtr((ulong)memoryMb * 1024UL * 1024UL);
    if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))))
      throw new Win32Exception();

    ProcessStartInfo info = new ProcessStartInfo(file, arguments);
    info.UseShellExecute = false;
    info.CreateNoWindow = true;
    info.RedirectStandardInput = true;
    info.RedirectStandardOutput = true;
    info.RedirectStandardError = true;
    info.WorkingDirectory = String.IsNullOrEmpty(cwd) ? Environment.CurrentDirectory : cwd;
    info.EnvironmentVariables.Remove("REA_JOB_SPEC");
    info.EnvironmentVariables.Remove("PSModulePath");
    if (modulePath != null) info.EnvironmentVariables["PSModulePath"] = modulePath;

    Process child = Process.Start(info);
    if (!AssignProcessToJobObject(job, child.Handle)) {
      int error = Marshal.GetLastWin32Error();
      if (!child.WaitForExit(100)) {
        child.Kill();
        throw new Win32Exception(error);
      }
    }

    Stream stderr = Console.OpenStandardError();
    byte[] ready = Encoding.ASCII.GetBytes(marker);
    stderr.Write(ready, 0, ready.Length);
    stderr.Flush();

    child.StandardInput.BaseStream.Close();
    Thread outPump = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
    Thread errPump = Pump(child.StandardError.BaseStream, stderr);
    child.WaitForExit();
    outPump.Join(1000);
    errPump.Join(1000);
    return child.ExitCode;
  }
}
'@
  $spec = $env:REA_JOB_SPEC | ConvertFrom-Json
  $modulePath = [System.Management.Automation.Language.NullString]::Value
  if ($null -ne $spec.modulePath) { $modulePath = [string]$spec.modulePath }
  $code = [ReaJob]::Run($spec.command, $spec.commandLine, $spec.cwd, [long]$spec.memoryLimitMb, $spec.marker, $modulePath)
  [Environment]::Exit($code)
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  [Environment]::Exit(1)
}
`;

export function computeDynamicHeapGb(binarySizeBytes, totalRamBytes = os.totalmem()) {
  let tier = 24;
  if (binarySizeBytes <= 50 * MIB) tier = 4;
  else if (binarySizeBytes <= 200 * MIB) tier = 8;
  else if (binarySizeBytes <= 1024 * MIB) tier = 16;

  const maxSafe = Math.max(2, Math.floor((totalRamBytes / GIB) * 0.55));
  return Math.max(2, Math.min(tier, maxSafe));
}

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;

  const fallback = () => {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already exited or inaccessible.
    }
  };

  if (process.platform !== "win32") {
    fallback();
    return;
  }

  try {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    killer.on("error", fallback);
  } catch {
    fallback();
  }
}

function quoteWindowsArg(value) {
  const arg = String(value);
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function createJobLaunch(command, args, opts) {
  const { env = process.env, cwd, memoryLimitMb = 0, windowsVerbatimArguments = false } = opts;
  const root = process.env.SystemRoot || process.env.windir;
  const full = root && path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const marker = `__REA_JOB_${randomUUID()}__`;
  const spec = {
    command,
    commandLine: windowsVerbatimArguments ? args.join(" ") : args.map(quoteWindowsArg).join(" "),
    cwd: cwd ? String(cwd) : process.cwd(),
    memoryLimitMb,
    marker,
    modulePath: env.PSModulePath ?? null,
  };
  return {
    file: full && existsSync(full) ? full : "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"],
    env: { ...env, REA_JOB_SPEC: JSON.stringify(spec) },
    marker,
  };
}

export async function spawnGuardedProcess(command, args = [], opts = {}) {
  const {
    env = process.env,
    cwd,
    timeoutMs = 120_000,
    signal = null,
    memoryLimitMb = 0,
    windowsVerbatimArguments = false,
    maxStdoutBytes = 32 * 1024 * 1024,
    maxStderrBytes = 256 * 1024,
    useJobObject = true,
  } = opts;

  const started = Date.now();
  let timedOut = false;
  let aborted = Boolean(signal?.aborted);
  if (aborted) {
    return {
      code: -1,
      stdout: "",
      stderr: "",
      timedOut,
      aborted,
      oomSuspected: false,
      durationMs: 0,
      guardMode: "direct",
    };
  }

  const run = (launch) =>
    new Promise((resolve) => {
      const out = [];
      let outBytes = 0;
      let err = Buffer.alloc(0);
      let booted = false;
      let settled = false;
      let timer;
      let drain;
      let child;

      const onAbort = () => {
        aborted = true;
        if (child?.pid) killProcessTree(child.pid);
      };

      const finish = (code, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(drain);
        signal?.removeEventListener("abort", onAbort);
        const stderr = err.toString("utf8") + (error ? `\n${error.message}` : "");
        resolve({
          code: code ?? -1,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr,
          booted,
        });
      };

      try {
        child = spawn(launch?.file ?? command, launch?.args ?? args, {
          cwd,
          env: launch?.env ?? env,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: launch ? false : windowsVerbatimArguments,
          stdio: [launch ? "pipe" : "ignore", "pipe", "pipe"],
        });
      } catch (error) {
        finish(-1, error);
        return;
      }

      child.stdout?.on("data", (chunk) => {
        const part = chunk.subarray(0, Math.max(0, maxStdoutBytes - outBytes));
        if (part.length) out.push(part);
        outBytes += part.length;
      });

      child.stderr?.on("data", (chunk) => {
        err = Buffer.concat([err, chunk]);
        if (launch && !booted) {
          const at = err.indexOf(launch.marker);
          if (at >= 0) {
            booted = true;
            let end = at + Buffer.byteLength(launch.marker);
            if (err[end] === 13) end++;
            if (err[end] === 10) end++;
            err = Buffer.concat([err.subarray(0, at), err.subarray(end)]);
          }
        }
        if (err.length > maxStderrBytes) err = err.subarray(err.length - maxStderrBytes);
      });

      child.once("error", (error) => finish(-1, error));
      child.once("close", (code) => finish(code));
      child.once("exit", () => {
        drain = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, 1500);
      });

      if (timeoutMs > 0) {
        const remaining = Math.max(1, timeoutMs - (Date.now() - started));
        timer = setTimeout(() => {
          timedOut = true;
          if (child?.pid) killProcessTree(child.pid);
        }, Math.min(remaining, MAX_TIMER_MS));
      }

      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();

      if (launch && child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(`${HOST_SCRIPT}\n\n`);
      }
    });

  const canUseJob =
    useJobObject && memoryLimitMb > 0 && process.platform === "win32";
  const launch = canUseJob ? createJobLaunch(command, args, opts) : null;
  let result = await run(launch);
  let guardMode = launch ? "win32-job-object" : "direct";

  const guardBootFailed = launch && !result.booted && !timedOut && !aborted;
  if (guardBootFailed) {
    result = await run(null);
    guardMode = "direct";
  }

  const { code, stdout, stderr } = result;
  const oomSuspected = OOM_EXIT_CODES.has(code >>> 0) || stderr.includes(OOM_TEXT);
  return {
    code,
    stdout,
    stderr,
    timedOut,
    aborted,
    oomSuspected,
    durationMs: Date.now() - started,
    guardMode,
  };
}
