import assert from 'node:assert/strict'

// alpha.2 register() enforces its subset on OUTPUT only. Tool input schemas
// may use JSON Schema constraints outside that subset. Report that limitation
// separately instead of rejecting an otherwise mounted preset.
export function inspectSchemas(tools, validators) {
  return tools.map(tool => {
    const errors = [], warnings = []
    let inputSubset = true
    if (!tool.parameters || tool.parameters.type !== 'object' || Array.isArray(tool.parameters)) errors.push('Input schema must have an object root')
    else try { validators.assertObjectJsonSchema(tool.parameters) } catch (error) {
      inputSubset = false
      for (const message of error.violations ?? [error.message]) {
        if (/is not a supported keyword|additionalProperties must be a boolean/.test(message)) warnings.push(message)
        else errors.push(message)
      }
    }
    try { validators.assertSupportedJsonSchema(tool.output) } catch (error) { errors.push(error.message) }
    return {name: tool.name, valid: errors.length === 0, inputSubset, errors, warnings}
  })
}

// Validate declared samples using the installed Harness's schema implementation.
// Samples are data. This does not execute a tool body or an external business API.
export function checkSamples(tools, samples, validators) {
  assert(Array.isArray(samples) && samples.length <= 30, 'Provide at most 30 tool samples')
  const results = []
  for (const sample of samples) {
    assert(sample && Object.keys(sample).every(key => ['name','args','output'].includes(key)), 'Invalid tool sample')
    const tool = tools.find(tool => tool.name === sample.name)
    if (!tool) {results.push({name: sample.name, valid: false, errors: ['Tool is missing from the composed preset']}); continue}
    const inspection = inspectSchemas([tool], validators)[0]
    if (!inspection.valid) {
      results.push({name: sample.name, valid: false, status: 'failed', errors: inspection.errors})
      continue
    }
    const errors = inspection.inputSubset ? [...validators.validateJsonSchemaValue(tool.parameters, sample.args, '')] : []
    // Catch accidental schema omissions that permissive validation would allow
    // and an argument projection can discard before the custom callback.
    function fields(schema, value, path = '') {
      if (!schema || value === null || typeof value !== 'object') return
      if (Array.isArray(value)) {value.forEach((item,index) => fields(schema.items, item, path + '/' + index)); return}
      if (!schema.properties) return
      for (const [key, child] of Object.entries(value)) {
        if (!Object.hasOwn(schema.properties, key) && schema.additionalProperties !== true) errors.push('Undeclared input field ' + path + '/' + key)
        else fields(schema.properties[key], child, path + '/' + key)
      }
    }
    if (inspection.inputSubset) fields(tool.parameters, sample.args)
    if (Object.hasOwn(sample, 'output')) errors.push(...validators.validateJsonSchemaValue(tool.output, sample.output, '/output'))
    const status = errors.length ? 'failed' : inspection.inputSubset ? 'passed' : 'not-validated'
    results.push({name: sample.name, valid: status === 'not-validated' ? null : status === 'passed', status, errors,
      ...(inspection.warnings.length ? {warnings: inspection.warnings} : {})})
  }
  return results
}

// Startup composition and sample coverage are separate evidence. Unknown input
// validation must not turn into either a claimed sample pass or a startup error.
export function summarizeSamples(checks) {
  const failed = checks.filter(check => check.valid === false).length
  const validated = checks.filter(check => check.valid === true).length
  const notValidated = checks.length - failed - validated
  return {status: failed ? 'failed' : notValidated ? 'partial' : checks.length ? 'passed' : 'not-requested',
    total: checks.length, validated, failed, notValidated}
}
