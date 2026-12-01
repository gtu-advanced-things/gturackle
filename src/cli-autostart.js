import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const windows = process.platform === 'win32';

function powershell(script, env = process.env) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, env });
}

export function autostartFile(directory) {
  const id = createHash('sha256').update(windows ? directory.toLowerCase() : directory).digest('hex').slice(0, 16);
  const folder = windows
    ? powershell("[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; [Environment]::GetFolderPath('Startup', 'Create')").trim()
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart');
  if (!folder) throw new Error('The login startup folder is unavailable.');
  if (!windows && process.platform !== 'linux') throw new Error('Login autostart is available on Windows and Linux.');
  return join(folder, `gturackle-${id}.${windows ? 'lnk' : 'desktop'}`);
}

const psArgument = value => "'" + value.replaceAll("'", "''") + "'";

function desktopArgument(value) {
  const quoted = value.replace(/["`$\\]/g, '\\$&').replaceAll('%', '%%');
  return '"' + quoted.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r') + '"';
}

export function addAutostart(file, cli, { paths, address, portNumber }) {
  const launcher = process.env.GTURACKLE_LAUNCHER;
  const command = launcher && existsSync(launcher) ? [resolve(launcher)] : [process.execPath, cli];
  command.push('start', '--no-autostart', '--data-dir', paths.directory, '--host', address, '--port', String(portNumber));
  mkdirSync(dirname(file), { recursive: true });
  if (windows) {
    const encoded = Buffer.from('& ' + command.map(psArgument).join(' '), 'utf16le').toString('base64');
    powershell(`
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($env:GTURACKLE_AUTOSTART_SHORTCUT)
$shortcut.TargetPath = Join-Path $PSHOME 'powershell.exe'
$shortcut.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + $env:GTURACKLE_AUTOSTART_COMMAND
$shortcut.WindowStyle = 7
$shortcut.Description = 'Start the gturackle classroom database'
$shortcut.Save()
`, { ...process.env, GTURACKLE_AUTOSTART_SHORTCUT: file, GTURACKLE_AUTOSTART_COMMAND: encoded });
  } else {
    writeFileSync(file, `[Desktop Entry]\nType=Application\nName=gturackle\nExec=${command.map(desktopArgument).join(' ')}\nTerminal=false\n`,
      { mode: 0o600 });
  }
}

export function removeAutostart(file) {
  rmSync(file, { force: true });
}
