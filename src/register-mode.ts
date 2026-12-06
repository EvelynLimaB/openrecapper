/**
 * Detection of the `--register` CLI mode, kept dependency-free.
 *
 * `node dist/index.js --register` registers the slash commands and exits before
 * the gateway is contacted. That is how an operator who only has the container
 * (no Node, no `tsx`, no source checkout) can register commands:
 *
 *   podman run --rm --env-file .env <image> node dist/index.js --register
 *
 * Pure on purpose: the unit test imports this module without touching Discord.
 */

export const REGISTER_FLAG = '--register';

/**
 * True when argv asks for registration mode.
 *
 * Only an exact `--register` token counts: a stray `--register-something` or a
 * token that merely contains the word must never flip the bot into a mode that
 * exits right after boot.
 */
export function isRegisterMode(
  argv: readonly string[] | null | undefined,
): boolean {
  if (!Array.isArray(argv)) {
    return false;
  }

  return argv.some((arg) => arg === REGISTER_FLAG);
}
