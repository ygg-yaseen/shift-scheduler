#!/usr/bin/env node
// Command-line entry point: `shift-scheduler [start|seed [team name]|version|help]`.
import { readFileSync } from 'node:fs';

const [cmd = 'start', ...rest] = process.argv.slice(2);
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

switch (cmd) {
  case 'start':
    await import('../server.js');
    break;
  case 'seed':
    process.argv = [process.argv[0], 'seed.js', ...rest]; // seed.js reads the team name from argv[2]
    await import('../seed.js');
    break;
  case 'reset-password': {
    // Recovery for someone locked out (e.g. the only super admin): sets a temporary password, turns off
    // their two-step verification and signs them out everywhere. Runs against the same database file.
    const name = rest[0];
    if (!name) {
      console.error('Usage: shift-scheduler reset-password <username>');
      process.exit(1);
    }
    const { db } = await import('../db.js');
    const { hashPassword, newToken } = await import('../auth.js');
    const u = db.prepare('SELECT id, username, name, active FROM users WHERE username = ?').get(name);
    if (!u) {
      console.error(`No account with username "${name}".`);
      process.exit(1);
    }
    const temp = newToken(9); // 12 characters
    db.exec('BEGIN');
    db.prepare('UPDATE users SET password_hash = ?, totp_secret = NULL, totp_pending = NULL WHERE id = ?').run(hashPassword(temp), u.id);
    db.prepare('DELETE FROM backup_codes WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(u.id);
    db.exec('COMMIT');
    console.log(`Temporary password for ${u.username} (${u.name}): ${temp}`);
    console.log('Sign in with it, then change it on the Account page. Two-step verification was turned off for this account.');
    if (!u.active) console.log('Note: this account is deactivated. A super admin must reactivate it on the Users page before it can sign in.');
    break;
  }
  case 'version':
  case '--version':
  case '-v':
    console.log(pkg.version);
    break;
  case 'help':
  case '--help':
  case '-h':
    console.log(`Shift Scheduler ${pkg.version}

Usage:
  shift-scheduler [start]        Run the web app (default)
  shift-scheduler seed [team]    Add a demo team with sample employees
  shift-scheduler reset-password <username>
                                 Set a temporary password (for a locked-out admin)
  shift-scheduler version        Print the version

Settings (environment variables):
  PORT            Port to listen on (default 3000)
  DB_PATH         SQLite database file
  COOKIE_SECURE   Set to 1 when served over HTTPS
  TRUST_PROXY     Set to 1 behind a reverse proxy that sets X-Forwarded-For
  REQUIRE_2FA     Set to 1 to force two-step verification on (otherwise a super admin decides)
  TOTP_ISSUER     Name shown in authenticator apps`);
    break;
  default:
    console.error(`Unknown command "${cmd}". Run "shift-scheduler help".`);
    process.exit(1);
}
