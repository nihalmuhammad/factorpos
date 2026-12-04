/**
 * The PowerShell helper that sends raw ESC/POS to a Windows print queue (winspool), kept
 * apart from thermal.ts so it can be exercised on a Windows machine without the database.
 */
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Windows PowerShell 5.1 encodes redirected stdout/stderr with the console/OEM
// code page, so decoding those bytes as UTF-8 turns accented diagnostics into
// replacement characters. Every helper therefore switches its .NET writers to
// UTF-8 explicitly, and the console code page too where a console exists. The
// module-loading progress record is silenced because it is framing, not a
// device reason. Best-effort on purpose: this must never be able to break
// printing, so a failure here leaves the default streams in place.
const POWERSHELL_UTF8_PRELUDE = `
$ProgressPreference = 'SilentlyContinue'
try {
  $floUtf8 = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false
  $floOut = New-Object -TypeName System.IO.StreamWriter -ArgumentList ([Console]::OpenStandardOutput()), $floUtf8
  $floErr = New-Object -TypeName System.IO.StreamWriter -ArgumentList ([Console]::OpenStandardError()), $floUtf8
  $floOut.AutoFlush = $true
  $floErr.AutoFlush = $true
  [Console]::SetOut($floOut)
  [Console]::SetError($floErr)
  [Console]::OutputEncoding = $floUtf8
} catch { }
`;

/** Command line for a Windows PowerShell helper, with the UTF-8 stream
 * contract prefixed so no helper can emit console-code-page output. */
export function windowsPowerShellCommandArgs(script: string): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(`${POWERSHELL_UTF8_PRELUDE}${script}`, 'utf16le').toString('base64'),
  ];
}

// Write raw ESC/POS directly to Windows spooler via runtime-compiled C# (Add-Type).
// NOTE: no backslash escapes, backticks, or template expressions allowed in source.
export const WINSPOOL_HELPER_SOURCE = `
using System;
using System.Runtime.InteropServices;

public static class FloRawPrinter {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private class DOCINFO {
        [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
        [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PRINTER_INFO_2 {
        public IntPtr pServerName;
        public IntPtr pPrinterName;
        public IntPtr pShareName;
        public IntPtr pPortName;
        public IntPtr pDriverName;
        public IntPtr pComment;
        public IntPtr pLocation;
        public IntPtr pDevMode;
        public IntPtr pSepFile;
        public IntPtr pPrintProcessor;
        public IntPtr pDatatype;
        public IntPtr pParameters;
        public IntPtr pSecurityDescriptor;
        public uint Attributes;
        public uint Priority;
        public uint DefaultPriority;
        public uint StartTime;
        public uint UntilTime;
        public uint Status;
        public uint cJobs;
        public uint AveragePPM;
    }

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);

    [DllImport("winspool.drv", EntryPoint = "ClosePrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool ClosePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "GetPrinterW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool GetPrinter(IntPtr hPrinter, int Level, IntPtr pPrinter, uint cbBuf, out uint pcbNeeded);

    [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint StartDocPrinter(IntPtr hPrinter, int Level, [In] DOCINFO pDocInfo);

    [DllImport("winspool.drv", EntryPoint = "EndDocPrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool EndDocPrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "StartPagePrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool StartPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "EndPagePrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool EndPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "WritePrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool WritePrinter(IntPtr hPrinter, byte[] pBytes, int dwCount, out int dwWritten);

    private const uint PRINTER_ATTRIBUTE_WORK_OFFLINE = 0x00000400;

    private static string DescribeBlockingState(uint status, uint attributes) {
        // Physical faults first: an offline flag set with them must not let the TCP bypass print to a printer that cannot.
        if ((status & 0x00000010) != 0) return "printer is out of paper";
        if ((status & 0x00000008) != 0) return "printer has a paper jam";
        if ((status & 0x00400000) != 0) return "printer cover is open";
        if ((attributes & PRINTER_ATTRIBUTE_WORK_OFFLINE) != 0) return "printer is set to 'Use Printer Offline' in Windows";
        if ((status & 0x00000080) != 0) return "printer is offline";
        if ((status & 0x00001000) != 0) return "printer is not available";
        if ((status & 0x00100000) != 0) return "printer needs attention";
        if ((status & 0x00000002) != 0) return "printer reported an error";
        return null;
    }

    // OpenPrinter succeeds against the queue even when the device is unplugged,
    // so without this the job would silently spool and we would report success.
    private static void EnsureReady(IntPtr hPrinter) {
        uint needed = 0;
        GetPrinter(hPrinter, 2, IntPtr.Zero, 0, out needed);
        if (needed == 0) return;

        IntPtr buf = Marshal.AllocHGlobal((int)needed);
        try {
            uint unused = 0;
            if (!GetPrinter(hPrinter, 2, buf, needed, out unused)) return;
            PRINTER_INFO_2 info = (PRINTER_INFO_2)Marshal.PtrToStructure(buf, typeof(PRINTER_INFO_2));
            string problem = DescribeBlockingState(info.Status, info.Attributes);
            if (problem != null) throw new Exception(problem);
        } finally {
            Marshal.FreeHGlobal(buf);
        }
    }

    public static uint SendRaw(string printerName, byte[] bytes) {
        IntPtr hPrinter = IntPtr.Zero;
        if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero))
            throw new Exception("cannot open printer '" + printerName + "' (Win32 error " + Marshal.GetLastWin32Error() + ")");

        try {
            EnsureReady(hPrinter);

            DOCINFO docInfo = new DOCINFO();
            docInfo.pDocName = "FactorPOS Receipt";
            docInfo.pDataType = "RAW";

            uint jobId = StartDocPrinter(hPrinter, 1, docInfo);
            if (jobId == 0)
                throw new Exception("StartDocPrinter failed (Win32 error " + Marshal.GetLastWin32Error() + ")");

            try {
                if (!StartPagePrinter(hPrinter))
                    throw new Exception("StartPagePrinter failed (Win32 error " + Marshal.GetLastWin32Error() + ")");

                int written = 0;
                if (!WritePrinter(hPrinter, bytes, bytes.Length, out written))
                    throw new Exception("WritePrinter failed (Win32 error " + Marshal.GetLastWin32Error() + ")");
                if (written != bytes.Length)
                    throw new Exception("WritePrinter accepted " + written + " of " + bytes.Length + " bytes");

                EndPagePrinter(hPrinter);
            } finally {
                EndDocPrinter(hPrinter);
            }

            return jobId;
        } finally {
            ClosePrinter(hPrinter);
        }
    }
}
`;

// Executed as -EncodedCommand to bypass ExecutionPolicy restrictions on script files.
// Arguments passed via environment variables to avoid script parsing issues.
//
// FactorPOS: compiling the C# helper (Add-Type runs csc.exe) took seconds on every print,
// so the first print saves the compiled helper as a DLL (FLO_HELPER_DLL, named by a hash
// of its source) and later prints only load it. Any problem with the saved DLL falls back
// to the in-memory compile, so printing never depends on the cache. The printer and port
// lookups (WMI, also slow) only feed failure diagnostics and the queue bypass, so they run
// after a failed print instead of before every print.
export const WINSPOOL_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$name = $env:FLO_PRINTER_NAME
try {
  $file = $env:FLO_PRINT_FILE
  if ([string]::IsNullOrEmpty($name)) { throw 'no printer name supplied' }
  if ([string]::IsNullOrEmpty($file)) { throw 'no payload file supplied' }

  $helperSource = @'
${WINSPOOL_HELPER_SOURCE}
'@
  $helperMode = 'compiled'
  $dll = $env:FLO_HELPER_DLL
  if (-not [string]::IsNullOrEmpty($dll)) {
    try {
      if (-not [System.IO.File]::Exists($dll)) {
        $tmp = $dll + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
        $params = New-Object System.CodeDom.Compiler.CompilerParameters
        $params.GenerateInMemory = $false
        $params.GenerateExecutable = $false
        $params.OutputAssembly = $tmp
        [void]$params.ReferencedAssemblies.Add('System.dll')
        $provider = New-Object Microsoft.CSharp.CSharpCodeProvider
        $compiled = $provider.CompileAssemblyFromSource($params, $helperSource)
        if ($compiled.Errors.HasErrors) { throw 'helper compile failed' }
        # Another print may have saved it first; keep theirs.
        try { [System.IO.File]::Move($tmp, $dll) } catch { }
        if ([System.IO.File]::Exists($tmp)) { try { [System.IO.File]::Delete($tmp) } catch { } }
        $helperMode = 'saved'
      } else {
        $helperMode = 'cached'
      }
      [void][System.Reflection.Assembly]::LoadFrom($dll)
      if (-not ('FloRawPrinter' -as [type])) { throw 'saved helper has no printer type' }
    } catch {
      # A damaged saved helper is removed so the next print saves a fresh one.
      try { if ([System.IO.File]::Exists($dll)) { [System.IO.File]::Delete($dll) } } catch { }
      $helperMode = 'compiled'
    }
  }
  if (-not ('FloRawPrinter' -as [type])) {
    Add-Type -TypeDefinition $helperSource
    $helperMode = 'compiled'
  }
  Write-Output ('FLO_HELPER=' + $helperMode)

  $bytes = [System.IO.File]::ReadAllBytes($file)
  $jobId = [FloRawPrinter]::SendRaw($name, $bytes)
  Write-Output ('FLO_JOB_ID=' + $jobId)
  exit 0
} catch {
  $failure = $_.Exception.Message

  # Best-effort metadata for Tier-2 diagnostics. This is never included in the
  # anonymous telemetry payload and must not change the reported failure.
  try {
    $printerInfo = Get-CimInstance -ClassName Win32_Printer -Property Name,PrinterStatus,DriverName,PortName |
      Where-Object { $_.Name -eq $name } |
      Select-Object -First 1 Name,PrinterStatus,DriverName,PortName
    if ($printerInfo) {
      Write-Output ('FLO_PRINTER_INFO=' + ($printerInfo | ConvertTo-Json -Compress))
      # Lets a pre-spool refusal print straight to the queue's TCP/IP port.
      try {
        $portName = $printerInfo.PortName
        $tcpPort = Get-CimInstance -ClassName Win32_TCPIPPrinterPort -Property Name,HostAddress,PortNumber,Protocol,SNMPEnabled |
          Where-Object { $_.Name -eq $portName } |
          Select-Object -First 1 HostAddress,PortNumber,Protocol,SNMPEnabled
        if ($tcpPort) {
          Write-Output ('FLO_PRINTER_PORT=' + ($tcpPort | ConvertTo-Json -Compress))
        }
      } catch { }
    }
  } catch { }

  [Console]::Error.WriteLine($failure)
  [Console]::Error.Flush()
  exit 1
}
`;

/** FactorPOS: where the compiled print helper is saved; the name changes with its source. */
export function windowsPrintHelperDllPath(): string {
  const digest = crypto
    .createHash('sha256')
    .update(WINSPOOL_HELPER_SOURCE)
    .digest('hex')
    .slice(0, 16);
  // %TEMP% is per user; if it is cleared, the next print saves the helper again.
  return path.join(os.tmpdir(), `factorpos-raw-printer-${digest}.dll`);
}

/**
 * FactorPOS: compiles and saves the print helper DLL without printing, so the first
 * KOT after the till starts doesn't wait for the C# compile.
 */
export const WINSPOOL_HELPER_WARMUP_SCRIPT = `
$ErrorActionPreference = 'Stop'
$dll = $env:FLO_HELPER_DLL
if ([string]::IsNullOrEmpty($dll)) { Write-Output 'FLO_WARMUP=skipped'; exit 0 }
if ([System.IO.File]::Exists($dll)) { Write-Output 'FLO_WARMUP=cached'; exit 0 }
$helperSource = @'
${WINSPOOL_HELPER_SOURCE}
'@
$tmp = $dll + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
$params = New-Object System.CodeDom.Compiler.CompilerParameters
$params.GenerateInMemory = $false
$params.GenerateExecutable = $false
$params.OutputAssembly = $tmp
[void]$params.ReferencedAssemblies.Add('System.dll')
$provider = New-Object Microsoft.CSharp.CSharpCodeProvider
$compiled = $provider.CompileAssemblyFromSource($params, $helperSource)
if ($compiled.Errors.HasErrors) { Write-Output 'FLO_WARMUP=failed'; exit 1 }
try { [System.IO.File]::Move($tmp, $dll) } catch { }
if ([System.IO.File]::Exists($tmp)) { try { [System.IO.File]::Delete($tmp) } catch { } }
Write-Output 'FLO_WARMUP=saved'
exit 0
`;

/**
 * Runs WINSPOOL_HELPER_WARMUP_SCRIPT in the background on Windows when the helper
 * isn't saved yet. Never throws; a failure only means the first print compiles.
 */
export async function warmUpWindowsPrintHelper(
  deps: {
    platform?: NodeJS.Platform;
    exists?: (file: string) => boolean;
    run?: (args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
  } = {},
): Promise<'skipped' | 'cached' | 'saved' | 'failed'> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return 'skipped';
  const dll = windowsPrintHelperDllPath();
  const exists = deps.exists ?? ((file: string) => fs.existsSync(file));
  if (exists(dll)) return 'cached';
  const run =
    deps.run ??
    ((args: string[], env: NodeJS.ProcessEnv) =>
      new Promise<string>((resolve, reject) => {
        execFile(
          'powershell',
          args,
          { encoding: 'utf8', timeout: 60_000, windowsHide: true, env },
          (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
        );
      }));
  const startedAt = Date.now();
  try {
    const stdout = await run(windowsPowerShellCommandArgs(WINSPOOL_HELPER_WARMUP_SCRIPT), {
      ...process.env,
      FLO_HELPER_DLL: dll,
    });
    const result = /FLO_WARMUP=(saved|cached)/.exec(stdout)?.[1] as 'saved' | 'cached' | undefined;
    console.log(
      `[Printer] Print helper warm-up: ${result ?? 'unknown'} in ${Date.now() - startedAt} ms`,
    );
    return result ?? 'failed';
  } catch (error) {
    console.warn('[Printer] Print helper warm-up failed; the first print will compile it:', error);
    return 'failed';
  }
}
