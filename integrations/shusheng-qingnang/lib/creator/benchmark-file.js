import {createHash} from 'node:crypto'
import {ensure,validateContract} from './contracts.js'

export const BENCHMARK_FILE_LIMIT=1024*1024
export function benchmarkFileRequest(args) {
  ensure(typeof args.contractFile==='string'&&args.contractFile.trim()&&args.contractFile.length<=4000&&!/[\x00-\x1f]/.test(args.contractFile),'Invalid benchmark file path')
  ensure(args.contractFileSha256===undefined||typeof args.contractFileSha256==='string'&&/^[a-f0-9]{64}$/i.test(args.contractFileSha256),'Invalid benchmark file SHA-256')
  return {source:args.contractFile,expectedSha256:args.contractFileSha256?.toLowerCase()??null}
}

/** Data only: native Agent FS reads exact bytes; no scorer code is executed.
 * Caller retains failures in human diagnostics and redacts model-facing errors. */
export async function readBenchmarkFile(request,exec) {
  ensure(typeof exec?.readMaterial==='function','Benchmark files require native Agent filesystem access')
  exec.signal?.throwIfAborted()
  const bytes=await exec.readMaterial(request.source,BENCHMARK_FILE_LIMIT)
  exec.signal?.throwIfAborted()
  ensure((Buffer.isBuffer(bytes)||bytes instanceof Uint8Array)&&bytes.byteLength<=BENCHMARK_FILE_LIMIT,'Invalid or oversized benchmark file')
  const sha256=createHash('sha256').update(bytes).digest('hex')
  ensure(request.expectedSha256===null||request.expectedSha256===sha256,'Benchmark file SHA-256 mismatch')
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  ensure(Buffer.from(text).equals(Buffer.from(bytes))&&!text.includes('\0'),'Benchmark must be complete UTF-8 JSON')
  const contract=validateContract(JSON.parse(text))
  ensure(contract.evaluation.protocol==='rsi-v3','Imported benchmarks require RSI v3')
  return {contract,receipt:{source:request.source,size:bytes.byteLength,sha256,kind:'supplied-benchmark',modelDesigned:false}}
}

export const benchmarkImportFailure=id=>Object.assign(new Error(`Supplied benchmark import did not complete; inspect private diagnostics before another attempt. Import reference: ${id}`),{code:'BENCHMARK_IMPORT_FAILED'})
