/** Validate observable help behavior separately from a successful process exit. */
export function assertCliHelpOutput(packageName: string, output: string): void {
  const text = output.replace(/\u001b\[[0-9;]*m/g, '').trim()
  if (text === '') throw new Error('CLI help verification failed: command exited successfully without help output')
  const help = /\busage\s*:|\boptions\s*:|\bcommands\s*:|--help\b|用法\s*[:：]|选项\s*[:：]/i.test(text)
  if (!help && /Which starter project|Enter number\s*\(|Welcome to .*project initializer/i.test(text)) {
    throw new Error('CLI help verification failed: an interactive project initializer is not a non-interactive help response')
  }
  if ((packageName === '@medplum/cli' || packageName === 'medplum') && !/\busage\s*:\s*medplum\b/i.test(text)) {
    throw new Error('Medplum CLI verification failed: expected the medplum command interface')
  }
}
