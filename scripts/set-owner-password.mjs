/* global Buffer, console, process */

import { randomBytes, scrypt } from 'node:crypto';
import pg from 'pg';

const { Client } = pg;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const MIN_PASSWORD_LENGTH = 12;
const DEFAULT_OWNER_ACCOUNT_ID = 'owner';

function printUsage() {
  console.error(
    [
      'Usage:',
      '  node scripts/set-owner-password.mjs --hash-only',
      '  node scripts/set-owner-password.mjs [--username <name>]',
      '',
      'Password input:',
      '  Reads SONORAN_OWNER_PASSWORD env var, piped stdin, or muted interactive prompt.',
      '  In database mode (without --hash-only), DATABASE_URL is required.',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  let hashOnly = false;
  let username = process.env.SONORAN_OWNER_USERNAME?.trim() || 'owner';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else if (arg === '--hash-only') {
      hashOnly = true;
    } else if (arg === '--username') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--username requires a value');
      }
      username = next.trim();
      i += 1;
    } else if (arg.startsWith('--username=')) {
      username = arg.slice('--username='.length).trim();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!hashOnly && (!username || username.length > 64)) {
    throw new Error('Username must be between 1 and 64 characters');
  }

  return { hashOnly, username };
}

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = randomBytes(SCRYPT_SALT_BYTES);
    scrypt(
      password,
      salt,
      SCRYPT_KEYLEN,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM },
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(
          `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derivedKey.toString('hex')}`,
        );
      },
    );
  });
}

async function readStdinSecret() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  const combined = Buffer.concat(chunks).toString('utf8');
  return combined.replace(/\r?\n$/, '');
}

function promptMuted(promptText) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    stderr.write(promptText);

    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();

    let value = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };

    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup();
          stderr.write('\n');
          reject(new Error('Aborted'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stderr.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };

    stdin.on('data', onData);
  });
}

async function readPassword(requireConfirmation) {
  if (typeof process.env.SONORAN_OWNER_PASSWORD === 'string' && process.env.SONORAN_OWNER_PASSWORD.length > 0) {
    return process.env.SONORAN_OWNER_PASSWORD;
  }

  if (!process.stdin.isTTY) {
    return readStdinSecret();
  }

  const password = await promptMuted('Owner password (min 12 chars): ');
  if (requireConfirmation) {
    const confirmation = await promptMuted('Confirm owner password: ');
    if (password !== confirmation) {
      throw new Error('Passwords do not match');
    }
  }
  return password;
}

async function main() {
  const { hashOnly, username } = parseArgs(process.argv.slice(2));
  const password = await readPassword(!hashOnly);

  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }

  const passwordHash = await hashPassword(password);

  if (hashOnly) {
    console.log(passwordHash);
    return;
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required unless --hash-only is specified');
  }

  const client = new Client({ connectionString: databaseUrl });
  try {
    await client.connect();
  } catch {
    throw new Error('Database connection failed');
  }

  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO owner_accounts (id, username, password_hash, created_at, updated_at)
       VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (id) DO UPDATE SET
         username = EXCLUDED.username,
         password_hash = EXCLUDED.password_hash,
         updated_at = now()`,
      [DEFAULT_OWNER_ACCOUNT_ID, username, passwordHash],
    );
    const revokeResult = await client.query(
      `UPDATE user_sessions
       SET revoked_at = now()
       WHERE account_id = $1 AND revoked_at IS NULL`,
      [DEFAULT_OWNER_ACCOUNT_ID],
    );
    await client.query('COMMIT');
    const revokedCount = revokeResult.rowCount ?? 0;
    console.log(
      `Updated owner account "${username}" (revoked ${revokedCount} active session${revokedCount === 1 ? '' : 's'}).`,
    );
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Failed to set owner password');
  process.exitCode = 1;
});
