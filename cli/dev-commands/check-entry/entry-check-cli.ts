// LOCKED: false
import {
  installVerifyCommand,
  installVerifyHelp,
  runEntryChecks,
} from '../../commands/install/install-verify-cli.js'
import { readEntryChecks } from '../../core/installer/engine/install-execution.js'

export { readEntryChecks, runEntryChecks }
export const entryCheckHelp = installVerifyHelp

/** 数据：维护者 check-entry 命令行参数；算法：兼容转发至统一 install verify 三阶段验证入口并默认输出 JSON。 */
export async function entryCheckCommand(args: string[]): Promise<void> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    process.stdout.write(entryCheckHelp)
    return
  }
  return installVerifyCommand(args, { defaultJson: true })
}
