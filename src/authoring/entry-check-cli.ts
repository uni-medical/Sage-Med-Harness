// LOCKED: false
import { readEntryChecks } from '../cli/install-execution.js'
import {
  installVerifyCommand,
  installVerifyHelp,
  runEntryChecks,
} from '../cli/install-verify-cli.js'

export { readEntryChecks, runEntryChecks }
export const entryCheckHelp = installVerifyHelp

/** 数据：check --scope entry 命令行参数；算法：兼容转发至统一 install verify 三阶段验证入口并默认输出 JSON。 */
export async function entryCheckCommand(args: string[]) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    process.stdout.write(entryCheckHelp)
    return
  }
  return installVerifyCommand(args, { defaultJson: true })
}
