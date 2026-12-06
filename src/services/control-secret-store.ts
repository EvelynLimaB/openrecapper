import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Config } from '../config';

/**
 * CONTROL_SECRET resolution with a self-provisioned fallback.
 *
 * The control bridge and `/pair` must share one secret. Requiring the operator
 * to generate it in `.env` was the last manual step of the GM app setup, so
 * when `CONTROL_SECRET` is absent we generate 32 random bytes (hex) once and
 * persist them to `data/control-secret` (mode 0600 where the platform honours
 * it). Later boots read the same value, so a paired app keeps working.
 *
 * Precedence:
 *   1. `CONTROL_SECRET` from the environment, when non-empty (explicit wins)
 *   2. `data/control-secret`
 *   3. a freshly generated value, written to `data/control-secret`
 *
 * The value is never logged: only the fact that it was generated, and where.
 */

const SECRET_BYTES = 32;

/** Test helper / escape hatch: override where the secret lives. */
export function getControlSecretPath(): string {
  return (
    process.env.CONTROL_SECRET_FILE ||
    path.join(__dirname, '..', '..', 'data', 'control-secret')
  );
}

const cache = new Map<string, string>();

export interface ControlSecretOptions {
  /**
   * Explicit secret. `undefined` uses `Config.CONTROL_SECRET`; pass `''` to
   * force the file path (used by tests so a developer `.env` cannot leak in).
   */
  envSecret?: string;
  /** Override the file path (tests). */
  filePath?: string;
  /** Override logging (tests). */
  logger?: (message: string) => void;
}

/** Human-readable path for logs: relative to the project root when possible. */
function displayPath(filePath: string): string {
  const root = path.join(__dirname, '..', '..');
  const relative = path.relative(root, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return filePath;
  }
  return relative.split(path.sep).join('/');
}

/**
 * Write the secret atomically (tmp file + rename) so a crash can never leave a
 * half-written secret that the next boot would read as garbage.
 */
function writeSecret(filePath: string, secret: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;

  fs.writeFileSync(tmpPath, secret + '\n', { encoding: 'utf8', mode: 0o600 });

  // Windows maps modes onto an attribute and ignores the rest; never let a
  // chmod failure lose an already-generated secret.
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    /* best effort */
  }

  fs.renameSync(tmpPath, filePath);

  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* best effort */
  }
}

function readSecret(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }

    const value = fs.readFileSync(filePath, 'utf8').trim();
    return value.length > 0 ? value : null;
  } catch (error) {
    console.error('[ControlSecret] Failed to read the stored secret:', error);
    return null;
  }
}

/**
 * Return the control secret, generating and persisting one when neither the
 * environment nor `data/control-secret` provides it.
 */
export function resolveControlSecret(
  options: ControlSecretOptions = {},
): string {
  const envSecret = options.envSecret ?? Config.CONTROL_SECRET;

  if (envSecret) {
    return envSecret;
  }

  const filePath = options.filePath ?? getControlSecretPath();
  const cached = cache.get(filePath);

  if (cached) {
    return cached;
  }

  const existing = readSecret(filePath);

  if (existing) {
    cache.set(filePath, existing);
    return existing;
  }

  const generated = crypto.randomBytes(SECRET_BYTES).toString('hex');
  const log = options.logger ?? ((message: string) => console.log(`[ControlSecret] ${message}`));

  try {
    writeSecret(filePath, generated);
    log(`control secret gerado em ${displayPath(filePath)}`);
  } catch (error) {
    // In-memory only: the bridge and /pair still agree for this process, so
    // pairing works; the app will need a new code after a restart.
    console.error(
      '[ControlSecret] Could not persist the generated secret; it will not survive a restart:',
      error,
    );
    log('using an in-memory control secret for this run');
  }

  cache.set(filePath, generated);
  return generated;
}

/** Test helper: drop the memoized secrets. */
export function resetControlSecretCache(): void {
  cache.clear();
}
