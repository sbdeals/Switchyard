import { spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Session } from "electron";
import { watchComputerSession } from "./computer-session.js";
import { log } from "./logging.js";

// NVIDIA NOCA v0.0.2 Windows x64. Never download a controller or accept a command
// or path from the dashboard. The owner enrolls a single local installation.
const supervisor = String.raw`
$ErrorActionPreference = 'Stop'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if ([Security.Principal.WindowsPrincipal]::new($id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {exit 1}
$base = [Environment]::GetFolderPath('LocalApplicationData')
if (!$base -or $base -ne $env:LOCALAPPDATA) {exit 1}
$dir = Join-Path $base 'Switchyard\NOCA'
$exe = Join-Path $dir 'computer_controller.exe'
$receipt = Join-Path $dir 'pairing.json'
foreach ($path in @((Split-Path $dir),$dir,$receipt,$exe,'controller.auth','leaf.pem','leaf-key.pem','ca.pem')) {
  if (![IO.Path]::IsPathRooted($path)) { $path = Join-Path $dir $path }
  if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {exit 1}
}
if ((Get-Acl -LiteralPath $receipt).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $id.User.Value) {exit 1}
if ((Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json).revision -cne $env:SWITCHYARD_REVISION) {exit 1}
Remove-Item Env:SWITCHYARD_REVISION
function listening { @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq 18963).Count }
if (listening) {exit 0}
$inputClosed = [Console]::OpenStandardInput().ReadAsync([byte[]]::new(1),0,1)
$binary = [IO.File]::OpenRead($exe)
try {
  if ((Get-FileHash -InputStream $binary -Algorithm SHA256).Hash -ne '363e6d1cc23cec7918e796fa38cc09407f7a282eb54327c1a6c5f8a3e6275597') {exit 1}
  # Electron can terminate this supervisor before PowerShell runs finally.
  # Join a private job before creating any controller process. Only this
  # supervisor holds its handle, so Windows tears down the whole tree on exit.
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class SwitchyardJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long ProcessTime, JobTime;
    public uint LimitFlags;
    public UIntPtr MinWorkingSet, MaxWorkingSet;
    public uint ActiveProcesses;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public BasicLimits Basic;
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();

  public static void OwnSupervisor() {
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectExtendedLimitInformation = 9;
    var limits = new ExtendedLimits();
    limits.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // Unnamed, non-inheritable, intentionally held until process exit.
    var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    if (job == IntPtr.Zero ||
        !SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)) ||
        !AssignProcessToJobObject(job, GetCurrentProcess())) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
  }
}
'@
  [SwitchyardJob]::OwnSupervisor()
  if ($inputClosed.IsCompleted) {exit 0}
  # Direct creation inherits the job. Keep NOCA off the supervisor's private
  # EOF and readiness pipes and discard its output without blocking on it.
  $start = [Diagnostics.ProcessStartInfo]::new($exe)
  $start.WorkingDirectory = $dir
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $p = [Diagnostics.Process]::Start($start)
  $p.StandardInput.Close()
  $outputDrain = $p.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
  $errorDrain = $p.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
  for ($i=0; $i -lt 40; $i++) {
    if ($inputClosed.IsCompleted -or $p.HasExited) {exit 0}
    if (listening) {break}
    Start-Sleep -Milliseconds 500
  }
  $bound = @(Get-NetTCPConnection -State Listen -LocalPort 18963)
  if ($bound.Count -ne 1 -or $bound[0].LocalAddress -ne '127.0.0.1') {exit 1}
  $listener = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $bound[0].OwningProcess)
  if ($listener.ExecutablePath -ne $exe -or ($listener.ProcessId -ne $p.Id -and $listener.ParentProcessId -ne $p.Id)) {exit 1}
  if ($inputClosed.IsCompleted -or $p.HasExited) {exit 0}
  # A single ready byte confirms our child owns the loopback listener.
  [Console]::OpenStandardOutput().WriteByte(1)
  while (!$inputClosed.IsCompleted -and !$p.WaitForExit(500)) {}
} finally {
  $binary.Dispose()
}
`;

function startController(root: string, local: string, revision: string) {
  const windows = join(root, "System32");
  const shell = join(windows, "WindowsPowerShell", "v1.0");
  const dir = join(local, "Switchyard", "NOCA");
  const child = spawn(join(shell, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", supervisor], {
    windowsHide: true, cwd: windows, stdio: ["pipe", "pipe", "ignore"],
    // Only file paths, never bearer tokens or the dashboard's environment.
    env: {
      // Keep native executable discovery available to Windows PowerShell 5.1.
      SystemRoot: root, WINDIR: root, PATH: [windows, root, shell].join(";"), PATHEXT: ".EXE", PSModulePath: join(shell, "Modules"),
      LOCALAPPDATA: local, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA,
      TEMP: process.env.TEMP, TMP: process.env.TMP, ProgramData: process.env.ProgramData,
      SWITCHYARD_REVISION: revision, COMPUTER_INTERACTION_HOST: "127.0.0.1", COMPUTER_INTERACTION_PORT: "18963",
      NOCA_SERVICE_CREDENTIAL_FORMAT: "sha256-v1", NOCA_SERVICE_AUTH_PUBLIC_DOCS: "false",
      NOCA_SERVICE_AUTH_TOKEN_FILE: join(dir, "controller.auth"), NOCA_SERVICE_TLS_CERT_FILE: join(dir, "leaf.pem"),
      NOCA_SERVICE_TLS_KEY_FILE: join(dir, "leaf-key.pem"), NOCA_SERVICE_TLS_CA_FILE: join(dir, "ca.pem"),
      SEMANTIC_STATE_TTL_MS: "120000", VISUAL_STATE_TTL_MS: "120000", NATIVE_LOOK_TTL_MS: "120000",
    },
  });
  return child;
}

async function receiptRevision(local: string): Promise<string | undefined> {
  const receipt = join(local, "Switchyard", "NOCA", "pairing.json");
  const stat = await lstat(receipt);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256) return;
  const marker = JSON.parse((await readFile(receipt, "utf8")).replace(/^\uFEFF/, ""));
  const revision = marker?.revision;
  if (typeof revision !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(revision)) return;
  return revision;
}

async function pairedRevision(ses: Session, dashboard: string, local: string): Promise<string | undefined> {
  const revision = await receiptRevision(local);
  if (!revision) return;
  const response = await ses.fetch(dashboard + "/api/agent/computer-use", {
    credentials: "include", redirect: "error", signal: AbortSignal.timeout(8_000),
  });
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("application/json")) return;
  const controllers = await response.json();
  if (Array.isArray(controllers) && controllers.some((c) => c?.controller === "computer" && c.revision === revision)) return revision;
}

export function watchComputerController(ses: Session, dashboard: string, active: () => boolean, secret: string) {
  const { LOCALAPPDATA: local, SystemRoot: root } = process.env;
  if (!local || !root || !secret || !/^http:\/\/127\.0\.0\.1:\d+$/.test(dashboard)) return;
  let owned: { revision: string; child: ReturnType<typeof startController>; verified: boolean } | undefined;
  let closing: ReturnType<typeof startController> | undefined;
  let generation = 0;
  let stopped = false;
  let held = false;
  const close = () => {
    if (!owned) return;
    closing = owned.child;
    owned = undefined;
    closing.stdin.end(); // EOF also releases the controller if Electron crashes.
    control.changed(); // Never sign a task heartbeat after losing the stop channel.
  };
  const control = watchComputerSession(ses, dashboard, secret, () => receiptRevision(local), active, (hold) => {
    held = hold;
    if (hold) { generation++; close(); }
    else if (!stopped) void check();
  });
  const check = async () => {
    const current = ++generation;
    if (stopped || !active()) {
      control.changed();
      return close();
    }
    const revision = await pairedRevision(ses, dashboard, local).catch(() => undefined);
    if (current !== generation) return;
    if (!revision || held || !active()) return close();
    if (closing) return;
    if (owned) {
      if (owned.revision !== revision) return close();
      if (owned.verified) control.changed(revision);
      return;
    }
    const child = startController(root, local, revision);
    owned = { revision, child, verified: false };
    // A matching receipt alone cannot guarantee that Esc can stop input.
    // An occupied port, a failed launch or a lost pipe must never enable a task.
    let failed = false;
    const lost = () => {
      if (owned?.child !== child) return;
      failed = true;
      generation++;
      close();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (owned?.child !== child) return;
      if (owned.verified || chunk.length !== 1 || chunk[0] !== 1 ||
          child.exitCode !== null || child.signalCode !== null || !active()) return lost();
      owned.verified = true;
      void check(); // Recheck the current owner and receipt after startup.
    });
    child.stdout.once("end", lost);
    child.stdout.once("close", lost);
    child.stdout.on("error", lost);
    child.stdin.once("close", lost);
    child.stdin.on("error", lost);
    child.once("exit", lost);
    child.on("error", () => { lost(); log("Could not start the paired Windows controller."); });
    child.once("close", (code) => {
      lost();
      // Don't race an in-progress Stop for the same port after the server
      // confirms cancellation. Recheck the receipt once the old tree exits.
      if (closing === child) {
        closing = undefined;
        // On a launch failure or port conflict, wait for the next periodic check.
        if (!failed && !held && !stopped) void check();
      }
      if (code) log("The paired Windows controller could not be verified or started.");
    });
  };
  const timer = setInterval(check, 15_000);
  void check();
  return {
    check,
    stop() { stopped = true; generation++; clearInterval(timer); control.stop(); close(); },
  };
}
