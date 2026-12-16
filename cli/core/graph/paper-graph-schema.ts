// LOCKED: false
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {Ajv2020} from 'ajv/dist/2020.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'

const schema=(name:string)=>JSON.parse(readFileSync(new URL('../../../docs/schemas/'+name+'.schema.json',import.meta.url),'utf8'))
const ajv=new Ajv2020({strictTypes:false,strictSchema:false,ownProperties:true,validateFormats:false})
for (const name of ['entry-index','capability-registry','interface-contracts']) ajv.addSchema(schema(name))
const validate=ajv.compile(schema('paper-graph'))

// Check the wire format and the content digest. Do not print source contents in errors.
export function assertPaperGraph(value:unknown) {
  assert(validate(value),'invalid paper graph: '+ajv.errorsText(validate.errors))
  const {digest,...body}=value as Record<string,unknown>
  for (const {pythonProject:project,componentType} of body.nodes as Array<{
    pythonProject?:{entry:string;files:{path:string}[]};componentType:string
  }>) {
    if (!project) continue
    const paths=new Set(project.files.map(f=>f.path))
    assert(componentType==='cli' && paths.has(project.entry) && paths.size===project.files.length,
      'invalid paper graph: Python sources do not match the entry')
  }
  assert(snapshotDigest(body)===digest,'graph snapshot changed')
}
