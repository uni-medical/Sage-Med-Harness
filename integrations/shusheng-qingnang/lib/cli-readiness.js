import {stat} from 'node:fs/promises'
import {join} from 'node:path'

export const CLI_SETUP_MESSAGE='SageMed CLI 尚未就绪。请在插件配置中设置 catalogDir / ecosystemDir，指向包含 dist/bin/sagemed-cli.js 的目录；安装依赖并构建后重试。组件生态的内嵌目录仍可浏览。'
export function cliSetupError(cause){
 return Object.assign(new Error(CLI_SETUP_MESSAGE,{cause}),{status:503,code:'DSH_MED_CLI_UNAVAILABLE'})
}
// File presence is configuration guidance, never an execution/compatibility check.
export async function inspectCliReadiness(cfg){
 const configured=typeof cfg.catalogDir==='string'&&!!cfg.catalogDir.trim()
 let entryPointPresent=false
 if(configured)try{entryPointPresent=(await stat(join(cfg.catalogDir,'dist','bin','sagemed-cli.js'))).isFile()}
 catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code))entryPointPresent=null}
 return {configured,entryPointPresent,runtimeVerified:false,...(entryPointPresent===true?{}:{message:CLI_SETUP_MESSAGE})}
}
