// LOCKED: false
export const LANGCARE_MCP_RUNTIME = {
  repository: 'langcare/langcare-mcp-fhir', revision: '430598bb5a76619ef55fa34fb1fd90c65f3d4783',
  packageName: '@langcare/langcare-mcp-fhir', version: '2.5.0',
  integrity: 'sha512-oT7el/WDaORXqR1IkEffoDQ4yOn1aivt/g8KEghiGheEyv1p6g+1BCXl3jUAJTMokF4KNYFiQT/OAfKhFqoebQ==',
  configEnvironment: 'LANGCARE_FHIR_CONFIG',
} as const

type Identity = { packageName?: string; version?: string; integrity?: string }

// 数据：原npm制品及显式参数；算法：仅该不可变制品缺少原-config参数时，使用配置路径环境变量。
export function langcareMcpConfigEnvironment(identity: Identity, args: readonly string[] = []): string[] {
  const fixed = LANGCARE_MCP_RUNTIME
  if (identity.packageName !== fixed.packageName || identity.version !== fixed.version || identity.integrity !== fixed.integrity
    || args.some(arg => /^--?config(?:=|$)/.test(arg))) return []
  return [fixed.configEnvironment]
}

const launcher = `const fs=require('node:fs');const path=require('node:path');const cp=require('node:child_process');const os=require('node:os');
const config=process.env.LANGCARE_FHIR_CONFIG;
try{if(!config||/[\\0\\r\\n]/.test(config)||!path.isAbsolute(config)||!fs.statSync(config).isFile())throw new Error();fs.accessSync(config,fs.constants.R_OK);}
catch{process.stderr.write('LangCare configuration requires LANGCARE_FHIR_CONFIG pointing to a readable absolute config file\\n');process.exit(1);}
const child=cp.spawn(process.argv[1],['-config',config,'-stdio',...process.argv.slice(2)],{stdio:'inherit',env:process.env});
const forward=signal=>{if(child.exitCode===null)child.kill(signal);};
process.on('SIGTERM',()=>forward('SIGTERM'));process.on('SIGINT',()=>forward('SIGINT'));
child.on('error',()=>{process.stderr.write('LangCare native process could not start\\n');process.exitCode=1;});
child.on('exit',(code,signal)=>{process.exitCode=code??(signal?128+(os.constants.signals[signal]??1):1);});`

// 数据：已验证原生入口与运行时配置引用；算法：透传stdio和信号，保留原程序，不将配置值嵌入挂载参数。
export function langcareMcpLaunch(identity: Identity, entrypoint: string, args: readonly string[]): { command: string; args: string[] } | undefined {
  if (langcareMcpConfigEnvironment(identity, args).length === 0) return undefined
  return { command: process.execPath, args: ['-e', launcher, '--', entrypoint, ...args] }
}
