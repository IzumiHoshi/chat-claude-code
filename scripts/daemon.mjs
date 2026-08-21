#!/usr/bin/env node
/**
 * Cross-platform npm dispatcher for the daemon script.
 *
 * Forwards `npm run daemon -- <args>` to scripts/daemon.ps1, picking the right
 * PowerShell executable for the host OS:
 *   - Windows: powershell.exe (preinstalled) or pwsh.exe if installed
 *   - macOS / Linux: pwsh (PowerShell Core)
 *
 * Replaces the old `bash scripts/daemon.sh` invocation that didn't work on
 * Windows. If PowerShell is missing, prints a clear install hint and exits.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const ps1 = resolve(here, 'daemon.ps1');

if (!existsSync(ps1)) {
  console.error(`daemon.ps1 not found at ${ps1}`);
  process.exit(1);
}

const isWin = process.platform === 'win32';

let cmd;
let cmdArgs;

if (isWin) {
  // Prefer PowerShell 7+ (pwsh.exe), fall back to Windows PowerShell 5.1 (powershell.exe).
  cmd = 'pwsh.exe';
  cmdArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, ...args];
} else {
  cmd = 'pwsh';
  cmdArgs = ['-NoProfile', '-File', ps1, ...args];
}

const child = spawn(cmd, cmdArgs, { stdio: 'inherit' });

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});

child.on('error', (err) => {
  if (err.code === 'ENOENT' && isWin) {
    // Fallback to Windows PowerShell 5.1 (preinstalled on Windows 10/11).
    const fallback = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, ...args],
      { stdio: 'inherit' }
    );
    fallback.on('exit', (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      else process.exit(code ?? 0);
    });
    fallback.on('error', (err2) => {
      if (err2.code === 'ENOENT') {
        console.error('PowerShell not found.');
        console.error('Windows should have powershell.exe by default.');
        console.error('If you removed it, install PowerShell from https://aka.ms/powershell');
        process.exit(1);
      } else {
        console.error(err2.message);
        process.exit(1);
      }
    });
    return;
  }
  if (err.code === 'ENOENT') {
    console.error('pwsh (PowerShell Core) not found.');
    console.error('Install it from:');
    console.error('  - macOS:   brew install --cask powershell');
    console.error('  - Linux:   https://learn.microsoft.com/powershell/scripting/install/installing-powershell');
    process.exit(1);
  }
  console.error(err.message);
  process.exit(1);
});