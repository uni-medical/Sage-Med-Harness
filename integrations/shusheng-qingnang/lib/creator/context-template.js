// Generated helper uses alpha.2 public services, retaining native write intent,
// per-execution sandbox policy and observation events. It is not a sandbox.
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {createHash} from 'node:crypto';
export async function taskContext(ctx,exec) {
 if(!exec?.agent||!ctx.workingDirectory?.ensure||!ctx.fs?.resolve||!ctx.fs?.processPath)throw new Error('Native task filesystem context is unavailable');
 const cwd=await ctx.workingDirectory.ensure(exec.agent,exec.signal);
 return {
  cwd,
  async target(input='.',{output=false}={}) {
   if(typeof input!=='string'||input.includes('\0'))throw new Error('Invalid task path');
   const absolute=resolve(cwd,input),r=relative(cwd,absolute);
   if(output&&(r==='..'||r.startsWith('..'+sep)||isAbsolute(r)))throw new Error('Output must stay inside this task directory');
   const target=await ctx.fs.resolve(absolute,{cwd,signal:exec.signal});
   if(output) {
    const actual=await ctx.fs.processPath(target);
    if(typeof actual!=='string'||!isAbsolute(actual))throw new Error('Native task output path is unavailable');
    const canonicalRelative=relative(cwd,actual);
    if(canonicalRelative==='..'||canonicalRelative.startsWith('..'+sep)||isAbsolute(canonicalRelative))throw new Error('Resolved output must stay inside this task directory');
   }
   return target;
  },
  async processPath(input='.',options) {return ctx.fs.processPath(await this.target(input,options));},
  async readArtifact(input) {
   if(typeof input!=='string'||!input.trim()||input.length>4096||/:/.test(input)||
      input.split(/[/\\]/).some(part=>!part||part==='.'||part==='..'))throw new Error('Use a task-relative artifact file path');
   exec.signal?.throwIfAborted();
   const target=await this.target(input.replaceAll('\\','/'),{output:true});
   const limit=32*1024*1024;
   const bytes=await ctx.fs.readBytes(target,exec.signal,limit+1);
   if(bytes.byteLength>limit)throw new Error('Artifact exceeds the 32 MiB evidence limit');
   return {bytes,artifactSha256:createHash('sha256').update(bytes).digest('hex')};
  },
  async writeText(input,content) {
   if(typeof content!=='string'||!ctx.fs.writeText||!ctx.waterfall||!ctx.emit)throw new Error('Native task write services are unavailable');
   exec.signal?.throwIfAborted();
   const target=await this.target(input,{output:true});
   const policy=ctx.get?.('sandboxPolicy')?.resolve?.({session:exec.agent.session});
   if(!policy||!['workspace-write','danger-full-access'].includes(policy.mode)||typeof policy.workspaceRoot!=='string')throw new Error('Native task write policy is unavailable or read-only');
   const intent=await ctx.waterfall('fs/write-intent',target,exec,()=>undefined);
   const outcome=await ctx.fs.writeText(target,content,intent,exec.signal,policy);
   ctx.emit('fs/observed',target,{kind:'present',version:outcome.version},exec);
   return outcome;
  },
 };
}

// A trial and its saved package use the same native task context.
export const CONTEXT_MODULE = `import {isAbsolute,relative,resolve,sep} from 'node:path';
import {createHash} from 'node:crypto';
export ${taskContext.toString().replaceAll('\r\n','\n')}
`;
