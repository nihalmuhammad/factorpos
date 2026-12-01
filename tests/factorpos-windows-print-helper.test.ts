/**
 * FactorPOS: runs the real Windows raw-print helper (PowerShell + winspool) against a printer
 * that does not exist, to prove the compiled helper is saved once and reused, and that a
 * missing or damaged saved helper falls back to compiling in memory. Windows only; it skips
 * elsewhere. Run in CI by .github/workflows/factorpos-windows-print.yml.
 */
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  WINSPOOL_HELPER_SCRIPT,
  windowsPowerShellCommandArgs,
  windowsPrintHelperDllPath,
} from '../main/printers/windows-raw-print-helper';

type Run = { code: number; stdout: string; stderr: string; ms: number };

let failures = 0;
function check(condition: boolean, label: string, extra = ''): void {
  if (condition) console.log(`  ✓ ${label}`);
  else {
    failures += 1;
    console.error(`  ✗ ${label}${extra ? `\n    ${extra}` : ''}`);
  }
}

function runHelper(env: Record<string, string | undefined>): Promise<Run> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      'powershell',
      windowsPowerShellCommandArgs(WINSPOOL_HELPER_SCRIPT),
      { encoding: 'utf8', timeout: 120_000, windowsHide: true, env: { ...process.env, ...env } },
      (error, stdout, stderr) => {
        const code = error ? Number((error as { code?: unknown }).code ?? 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr), ms: Date.now() - started });
      },
    );
  });
}

const mode = (run: Run) => /FLO_HELPER=(\w+)/.exec(run.stdout)?.[1] ?? '(none)';
const describe = (run: Run) =>
  `exit ${run.code}, ${run.ms} ms, stdout=${JSON.stringify(run.stdout.trim())}, stderr=${JSON.stringify(run.stderr.trim())}`;

async function main() {
  console.log('\n─── The saved helper path depends on the C# source ───');
  const dllPath = windowsPrintHelperDllPath();
  check(
    /factorpos-raw-printer-[0-9a-f]{16}\.dll$/.test(dllPath),
    'the helper is named by a hash of its source',
  );
  check(path.dirname(dllPath) === os.tmpdir(), 'the helper lives in the per-user temp folder');

  if (process.platform !== 'win32') {
    console.log('\nSkipping the PowerShell runs: they need Windows.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factorpos-print-helper-'));
  const payload = path.join(dir, 'payload.bin');
  fs.writeFileSync(payload, Buffer.from([0x1b, 0x40, 0x0a]));
  const dll = path.join(dir, 'helper.dll');
  const printer = `FactorPOS Missing Printer ${crypto.randomUUID()}`;
  const env = { FLO_PRINTER_NAME: printer, FLO_PRINT_FILE: payload };
  const refused = (run: Run) => run.code !== 0 && /cannot open printer/.test(run.stderr);

  try {
    console.log('\n─── First print saves the compiled helper ───');
    const first = await runHelper({ ...env, FLO_HELPER_DLL: dll });
    console.log(`    ${describe(first)}`);
    check(
      mode(first) === 'saved',
      'the first print compiles and saves the helper',
      describe(first),
    );
    check(fs.existsSync(dll), 'the helper DLL is on disk');
    check(refused(first), 'the missing printer is still reported', describe(first));

    console.log('\n─── Later prints load the saved helper ───');
    const second = await runHelper({ ...env, FLO_HELPER_DLL: dll });
    console.log(`    ${describe(second)}`);
    check(mode(second) === 'cached', 'the second print loads the saved helper', describe(second));
    check(refused(second), 'the failure reads the same with the saved helper', describe(second));
    console.log(`    timing: first ${first.ms} ms, cached ${second.ms} ms`);

    console.log('\n─── A damaged saved helper falls back and is replaced ───');
    fs.writeFileSync(dll, 'not an assembly');
    const damaged = await runHelper({ ...env, FLO_HELPER_DLL: dll });
    console.log(`    ${describe(damaged)}`);
    check(
      mode(damaged) === 'compiled',
      'a damaged helper falls back to compiling',
      describe(damaged),
    );
    check(refused(damaged), 'printing still reaches the printer step', describe(damaged));
    check(!fs.existsSync(dll), 'the damaged helper is removed');
    const resaved = await runHelper({ ...env, FLO_HELPER_DLL: dll });
    check(mode(resaved) === 'saved', 'the next print saves a fresh helper', describe(resaved));

    console.log('\n─── Without a helper path it compiles in memory, as before ───');
    const plain = await runHelper({ ...env, FLO_HELPER_DLL: undefined });
    check(mode(plain) === 'compiled', 'no path means the old in-memory compile', describe(plain));
    check(refused(plain), 'and the same failure', describe(plain));

    console.log('\n─── Two first prints at once both work ───');
    const racing = path.join(dir, 'racing.dll');
    const [a, b] = await Promise.all([
      runHelper({ ...env, FLO_HELPER_DLL: racing }),
      runHelper({ ...env, FLO_HELPER_DLL: racing }),
    ]);
    check(
      refused(a) && refused(b),
      'both reach the printer step',
      `${describe(a)} | ${describe(b)}`,
    );
    check(fs.existsSync(racing), 'one saved helper is kept');
    check(
      fs.readdirSync(dir).every((name) => !name.endsWith('.tmp')),
      'no temporary files are left behind',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main()
  .then(() => {
    if (failures > 0) {
      console.error(`\n${failures} check(s) failed`);
      process.exit(1);
    }
    console.log('\nWindows print helper: all checks passed');
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
