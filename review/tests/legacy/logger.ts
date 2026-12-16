/** Stand-in for the old `../legacy/logger`: keeps messages so tests can see what was only logged. */
export const logged: { level: string; args: unknown[] }[] = [];
export const logger = {
  warn: (...args: unknown[]) => void logged.push({ level: 'warn', args }),
  error: (...args: unknown[]) => void logged.push({ level: 'error', args }),
  info: (...args: unknown[]) => void logged.push({ level: 'info', args }),
};
