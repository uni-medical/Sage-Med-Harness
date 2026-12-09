/** An unfamiliar response can be preserved without counting it as help. */
export function assertCliHelpOutput(packageName: string, output: string): boolean {
  const text = output.replace(/\u001b\[[0-9;]*m/g, '').trim()
  if (text === '') throw new Error('CLI help verification failed: command exited successfully without help output')
  const help = /^[ \t]*(?:usage|options|flags|commands|用法|选项|命令)[ \t]*[:：]|^[ \t]*(?:-\w,[ \t]*)?--help(?:[ \t]{2,}|\t)/im.test(text)
  if (!help && /Which starter project|Enter number\s*\(|Welcome to .*project initializer/i.test(text)) {
    throw new Error('CLI help verification failed: an interactive project initializer is not a non-interactive help response')
  }
  if ((packageName === '@medplum/cli' || packageName === 'medplum') && !/\busage\s*:\s*medplum\b/i.test(text)) {
    throw new Error('Medplum CLI verification failed: expected the medplum command interface')
  }
  return help
}
