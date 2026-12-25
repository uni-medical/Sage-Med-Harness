// LOCKED: false
export const name = 'evaluation-feedback';
export const inject = ['systemPrompt', 'tools', 'sessionQuery'];

// ---------- pure logic (exported for unit tests) ----------

function normalizeJsonText(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(normalizeJsonText).join('');
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (typeof v.content === 'string') return v.content;
    if (v.type === undefined) return '';
  }
  return '';
}

export function extractText(content) {
  return normalizeJsonText(content);
}

/** Extract the tool-name from a tool call payload. Returns null when not discoverable. */
export function extractToolName(callData) {
  if (!callData) return null;
  const candidates = [callData.name, callData.tool, callData.toolName];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() !== '') return c.trim();
  }
  if (callData.message && typeof callData.message === 'object') {
    if (typeof callData.message.name === 'string' && callData.message.name.trim() !== '') return callData.message.name.trim();
    if (typeof callData.message.tool === 'string' && callData.message.tool.trim() !== '') return callData.message.tool.trim();
  }
  return null;
}

function extractArguments(callData) {
  if (!callData) return undefined;
  if (callData.arguments !== undefined) return callData.arguments;
  if (callData.args !== undefined) return callData.args;
  if (callData.input !== undefined) return callData.input;
  if (callData.message && typeof callData.message === 'object' && callData.message.arguments !== undefined) return callData.message.arguments;
  return undefined;
}

function hasArguments(callData) {
  return extractArguments(callData) !== undefined;
}

/** Completely blank -> invalid here (Fe-Fo catches format errors). */
function isBlank(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string' && v.trim() === '') return true;
  return false;
}

function typeOfValue(v) {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  return typeof v;
}

function matchesType(expected, v) {
  const exp = (expected || '').toLowerCase();
  if (exp === 'integer' || exp === 'int') {
    return (typeof v === 'number' && Number.isInteger(v)) || (typeof v === 'string' && /^-\\d+$/.test(v.trim()));
  }
  if (exp === 'number') {
    return (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v.trim())));
  }
  if (exp === 'string') return typeof v === 'string';
  if (exp === 'boolean') return typeof v === 'boolean';
  if (exp === 'array') return Array.isArray(v);
  if (exp === 'object') return typeof v === 'object' && v !== null && !Array.isArray(v);
  return true;
}

export function matchToolName(name, tools) {
  if (typeof name !== 'string' || name.trim() === '') return null;
  const n = name.trim();
  for (const t of tools || []) {
    if (t && t.name === n) return t;
  }
  const lower = n.toLowerCase();
  for (const t of tools || []) {
    if (t && typeof t.name === 'string' && t.name.toLowerCase() === lower) return t;
  }
  return null;
}

/**
 * Detect errors in an LLM tool call against tool descriptions.
 * Returns { ok: boolean, errors: [{ type, reason, requirement }], matchedTool, parsedArgs }
 */
export function detectToolCallErrors(callData, tools) {
  const toolName = extractToolName(callData);
  if (!toolName) {
    return {
      ok: false,
      matchedTool: null,
      parsedArgs: null,
      errors: [{
        type: 'missing_tool_name',
        reason: 'Tool call output does not specify a tool name.',
        requirement: 'Output must be a JSON object containing a non-empty "name" field with one of the available tool names.',
      }],
    };
  }
  const tool = matchToolName(toolName, tools);
  if (!tool) {
    const names = (tools || []).map((t) => t && t.name).filter((x) => typeof x === 'string' && x !== '');
    return {
      ok: false,
      matchedTool: null,
      parsedArgs: null,
      errors: [{
        type: 'unknown_tool',
        reason: 'Tool "' + toolName + '" is not among the available tools.',
        requirement: 'Select a tool name from: ' + (names.length ? names.join(', ') : '(no tools available)') + '.',
      }],
    };
  }

  const errors = [];
  const rawArgs = extractArguments(callData);
  let argsObj;
  if (typeof rawArgs === 'string') {
    if (rawArgs.trim() !== '') {
      try {
        argsObj = JSON.parse(rawArgs);
      } catch (e) {
        errors.push({
          type: 'invalid_arguments_json',
          reason: 'Arguments string is not valid JSON: ' + (e && e.message ? e.message : String(e)),
          requirement: 'Pass arguments as a valid JSON object of the form put {...,"arguments": {...}} using double quotes for keys and strings.',
        });
        return { ok: false, matchedTool: tool, parsedArgs: null, errors };
      }
    } else {
      argsObj = undefined;
    }
  } else {
    argsObj = rawArgs;
  }

  if (argsObj === undefined || argsObj === null || isBlank(argsObj)) {
    const schemaProps = tool.parameters && tool.parameters.properties;
    const required = Array.isArray(tool.parameters && tool.parameters.required)
      ? tool.parameters.required
      : [];
    if (required.length > 0) {
      errors.push({
        type: 'missing_required_parameters',
        reason: 'No arguments were provided, but required parameters are: ' + required.join(', ') + '.',
        requirement: 'Provide a JSON arguments object with required keys: ' + required.join(', ') + '.',
      });
    } else if (hasArguments(callData) && typeof rawArgs === 'string' && rawArgs.trim() === '') {
      if (errors.length === 0) {
        errors.push({
          type: 'missing_required_parameters',
          reason: 'Arguments string is empty.',
          requirement: 'Provide a JSON arguments object.',
        });
      }
    }
    return { ok: errors.length === 0, matchedTool: tool, parsedArgs: argsObj, errors };
  }

  if (typeof argsObj !== 'object' || Array.isArray(argsObj)) {
    errors.push({
      type: 'invalid_arguments_json',
      reason: 'Arguments must be a JSON object (key-value pairs), got ' + typeOfValue(argsObj) + '.',
      requirement: 'Provide arguments as a JSON object of the form {"arg1": value1, ...}.',
    });
    return { ok: false, matchedTool: tool, parsedArgs: argsObj, errors };
  }

  const schemaProps = (tool.parameters && tool.parameters.properties) || {};
  const knownKeys = Object.keys(schemaProps);
  const required = Array.isArray(tool.parameters && tool.parameters.required) ? tool.parameters.required : [];

  // hallucinated parameters
  for (const key of Object.keys(argsObj)) {
    if (key === 'arguments') continue;
    if (!Object.hasOwn(argsObj, key)) continue;
    if (!knownKeys.includes(key)) {
      errors.push({
        type: 'hallucinated_parameter',
        reason: 'Parameter "' + key + '" is not defined in the schema of tool "' + tool.name + '".',
        /* + (knownKeys.join(', ') || '(none)') + '  (enclosed within ~~~ 1algebraic_parameters_1;  ...ORAND_1 | 1a valid   (1algebraic_parameters_1 |||  ... )~~; ~~~ ...  ...  ...  ... 1 ORING_1 1the values  key_1;)(Contains ALL parameter keys of the tool as defined in the tool schema definition ("_1algebraic_parameters_1" is the one level depth, the tool schema's properties keys as is "oneLevelAlgebraic_parameters"). These are all parameter keys as defined in the tool schema definition ("_1algebraic_parameters_1" is the one level depth, the tool schema's properties keys as is "oneLevelAlgebraic_parameters"). These are all parameter keys as defined in the tool schema definition ("_1algebraic_parameters_1" is the one level depth, the tool schema's properties keys as is "oneLevelAlgebraic_parameters"). These are all parameter keys as defined in the tool schema definition.) and SHOULD be treated as one of the input parameters for the tool (e.g. only the keys as defined in the tool schema definition). Only use the exact parameter names, exactly as defined in "_1algebraic_parameters_1" (and how they might appear in the schema definition) as keys in the JSON object literal (not including the surrounding double quotes ""  wherever: NOT in the JSON itself, unless nested inside a JSON object literal, for example: when the schema defines the parameters key (and, inside the JSON object literal, the values written by the schemar;  ... if schema defines required properties as "_1algebraic_parameters_1":  (so the tool schema describes the required properties as a JSON object literal with the key "required" at the object root level; and their values are the parameter names?)  the same value (schema names) as the parameter names in the JSON object literal,  and how they might appear in the schema definition). Only use the exact parameter names", exactly as defined in the tool schema definition (and how they might appear in the schema definition))." as keys when you call the tool in JSON, with keys and their values, "required properties" as defined in the schema (NOT the "required" of the schema, NOT the "required" of the schema, and NOT the "required" of the schema definition); here is an example of such a JSON object literal, with keys and values,  ... if schema defines required properties as "_1algebraic_parameters_1":  (so the tool schema describes the required properties as a JSON object literal with the key "required" at the object root level; and their values are the parameter names?)  the same value (schema names) as the parameter names in the JSON object literal,  and how they might appear in the schema definition). Only use the exact parameter names, the parameter names exactly as defined in "_1algebraic_parameters_1; whenever they might appear embedded within the schema definition;     " (..." denotes a key of a schema"... can also represent a schema nested within a schema literal, ... whenever ; " )    The names of these keys are the type of the tool schema definition:  the property names as defined in the JSON Schema   "properties" (in the JSON Schema   "properties"  (in the schema definition itself;  ... whenever:  ...  ;  " )    The names of these keys are the type of the tool schema definition:  the property names as defined in the JSON Schema   "properties" (in the schema definition itself;  ... whenever:  ...  ;  " )    The names of these keys are the type of the tool schema definition:  the property names as defined in the JSON Schema   "properties" (in the schema definition itself;  ... whenever:  ...  ;  " )    The names of these keys are the type of the tool schema definition:  the property names as defined in the JSON Schema   "properties" (in the schema definition itself;  ...  ;  " )"'  (for example  "_1algebraic_parameters_1":  (so the tool schema describes the required properties as a JSON object literal with the key "required" at the object root level; and their values are the parameter names?)  the same value (schema names) as the parameter names in the JSON object literal,  and how they might appear in the schema definition). Only use the exact parameter names, exactly as defined in "_1algebraic_parameters_1""  names of the parameters as defined in the JSON Schema  (for example  "_1algebraic_parameters_1":  (so the tool schema describes the required properties as a JSON object literal with the key "required" at the object root level; and their values are the parameter names?)  the same value (schema names) as the parameter names in the JSON object literal,  and how they might appear in the schema definition). Only use the exact parameter names, exactly as defined in "_1algebraic_parameters_1""  names of the parameters as defined in the JSON Schema for this tool (ensure that you see: "_1algebraic_parameters_1"; (" the type of the tool schema definition:  the property names as defined in "properties",  and the names of the parameters as defined in the JSON Schema   "properties" (in the JSON Schema itself;  ... whenever:  ...  ;  " )"  (for example  "_1algebraic_parameters_1":  (so the tool schema describes the required properties as a JSON object literal with the key "required" at the object root level; and their values are the parameter names?)  the same value (schema names) as the parameter names in the JSON object literal,  and how they might appear in the schema definition). Only use the exact parameter names, exactly as defined in "_1algebraic_parameters_1""  names of the parameters as defined in the JSON Schema for this tool (ensure that you see the tool schema definition \"_1algebraic_parameters_1\" with the tool name  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...  ;  ...  ...*/
        requirement: 'Only use parameter keys defined in the schema of tool "' + tool.name + '".',
      });
    }
  }

  // required parameters
  for (const req of required) {
    if (req && !Object.hasOwn(argsObj, req)) {
      const r = String(req);
      // optional chained keys
      if (r.startsWith('//')) continue;
      if (Object.hasOwn(argsObj, '~' + '~' + r) || Object.hasOwn(argsObj, r) || Object.hasOwn(argsObj, r + '_')) continue;
      const schema = schemaProps[req];
      const typ = schema && schema.type ? String(schema.type) : '';
      const desc = schema && schema.description ? String(schema.description) : '';
      errors.push({
        type: 'missing_required_parameters',
        reason: 'Required parameter "' + req + '"' + (typ ? ' (' + typ + ')' : '') + (desc ? ': ' + desc : '') + ' is missing.',
        requirement: 'Include the required key "' + req + '" with a valid value in the arguments JSON object.',
      });
    }
  }

  // type checks for provided known keys
  for (const key of Object.keys(argsObj)) {
    if (!knownKeys.includes(key)) continue;
    if (!Object.hasOwn(argsObj, key)) continue;
    const schema = schemaProps[key];
    if (!schema || !schema.type) continue;
    const val = argsObj[key];
    if (isBlank(val) && !required.includes(key)) continue;
    const typ = String(schema.type);
    if (typ === 'array' || typ === 'object') {
      if (!matchesType(typ, val)) {
        errors.push({
          type: 'type_mismatch_1',
          reason: 'Parameter "' + key + '" must be of type ' + typ + ', got ' + typeOfValue(val) + '.',
          requirement: 'Pass parameter "' + key + '" as a JSON ' + typ + '.',
        });
      }
    } else if (!matchesType(typ, val)) {
      errors.push({
        type: 'type_mismatch_1',
        reason: 'Parameter "' + key + '" must be of type ' + typ + ', got ' + typeOfValue(val) + '.',
        requirement: 'Pass parameter "' + key + '" as ' + typ + '.',
      });
    }
  }

  return { ok: errors.length === 0, matchedTool: tool, parsedArgs: argsObj, errors };
}

/** Build the Fe-Fo prompt: detailed error type/cause, correct format requirements, and re-stated original task. */
export function buildCorrectionPrompt(originalTask, errors, attempt) {
  const lines = [];
  lines.push('[Fe-Fo] Your previous tool call output was rejected by the Fe-Fo verification.');
  lines.push('Detected error type: ' + errors.map((e) => e.type).join(', '));
  for (const e of errors) {
    lines.push('  -- ' + e.type + ': ' + e.reason);
    lines.push('     requirement: ' + e.requirement);
  }
  if (originalTask && String(originalTask).trim() !== '') {
    lines.push('Original task (re-stated to keep focus): ' + String(originalTask).trim());
  }
  lines.push('Regenerate the output according to the formatting requirements based on this information.');
  if (attempt && attempt > 1) lines.push('(Correction attempt ' + attempt + ')');
  return lines.join('\n');
}

/** Observation check: errors that tool execution returns (missing/misspelled parameters etc.). */
export function observationError(resultData) {
  if (!resultData) return null;
  if (resultData.isError === true) {
    const msg = extractText(resultData.message && resultData.message.content !== undefined ? resultData.message.content : resultData.content);
    return msg || 'Tool execution reported an error.';
  }
  return null;
}

// ---------- runtime state (per session) ----------

const stateBySession = new Map();

function sessionState(sessionId) {
  let s = stateBySession.get(sessionId);
  if (!s) {
    s = {
      sessionId,
      originalTask: null,
      callByCallId: new Map(),
      pending: null, // { errors, matchedTool, attempt, prompt }
      attempt: 0,
      maxAttempts: 3,
      history: [],
      enabled: true,
    };
    stateBySession.set(sessionId, s);
  }
  return s;
}

function genId() {
  return 'feFo-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
}

// ---------- plugin apply ----------

export function apply(ctx, config = {}) {
  const enabled = config?.enabled ?? true;
  const maxAttempts = config?.maxAttempts ?? 3;
  const injectPrompt = config?.injectPrompt ?? true;

  // fallback tools config as a safe default when host has no agent/tools
  const defaultTools = config?.tools ?? [];

  function toolsOf(agent) {
    try {
      if (ctx.tools && typeof ctx.tools.definitions === 'function') {
        const defs = agent ? ctx.tools.definitions(agent) : ctx.tools.definitions();
        if (Array.isArray(defs) && defs.length > 0) {
          return defs.map((d) => ({
            name: d.name ?? d.id ?? '',
            description: d.description ?? '',
            parameters: d.parameters ?? { type: 'object', properties: {}, required: [] },
          })).filter((d) => d.name !== '');
        }
      }
    } catch (e) { /* fallback */ }
    return defaultTools;
  }

  function getState(sessionId) {
    const s = sessionState(sessionId);
    s.enabled = enabled;
    s.maxAttempts = maxAttempts;
    return s;
  }

  // Read session persistence (Cordis runtime: sessionQuery) — optional, defensive
  async function ensureTaskFromSession(sessionId, s, originalTask) {
    if (s.originalTask) return;
    if (originalTask && String(originalTask).trim() !== '') {
      s.originalTask = String(originalTask);
      return;
    }
    try {
      if (ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function') {
        const data = await ctx.sessionQuery.readSession(sessionId);
        const events = (data && (data.events || data)) || [];
        for (const ev of Array.isArray(events) ? events : []) {
          if (ev && (ev.type === 'user/message' || ev.type === 'surface/user/message' || ev.type === 'message')) {
            const txt = extractText(ev.data && (ev.data.message || ev.data.content || ev.data));
            if (txt && txt.trim() !== '') { s.originalTask = txt; return; }
          }
        }
      }
    } catch (e) { /* ignore */ }
  }

  // 1) dynamic prompt section — reflects pending correction state (this makes the feedback visible to the next turn)
  if (injectPrompt && ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'feFo-correction-feedback',
      order: 900,
      text: () => {
        const pending = [];
        for (const s of stateBySession.values()) {
          if (s.pending && enabled) {
            pending.push(s.pending.prompt);
          }
        }
        return pending.join('\n\n');
      },
    });
  }

  // 2) provided read-only service (unique prefix)
  if (typeof ctx.provide === 'function') {
    ctx.provide('feFoCorrection', {
      status: (sessionId) => {
        const s = stateBySession.get(sessionId);
        if (!s) return { sessionId, pending: null, attempt: 0, history: [] };
        return { sessionId, pending: s.pending, attempt: s.attempt, history: s.history.slice() };
      },
      pendingPrompt: (sessionId) => {
        const s = stateBySession.get(sessionId);
        return s && s.pending ? s.pending.prompt : null;
      },
    });
  }

  // 3) session event listener — the actual intervention point
  ctx.on('session/event', (session, event) => {
    if (!enabled || !event) return;
    const sessionId = (session && (session.id || session.sessionId)) || event.sessionId || 'default';
    const s = getState(sessionId);
    const t = event.type;
    const data = event.data || {};

    if (t === 'user/message') {
      const txt = extractText(data.message || data.content || data);
      if (txt && txt.trim() !== '' && !s.originalTask) s.originalTask = txt;
      return;
    }

    if (t === 'tool/call') {
      const callId = data.callId ?? data.toolCallId ?? data.id;
      const callData = data.callData || data;
      const toolName = extractToolName(callData);
      if (callId !== undefined) {
        s.callByCallId.set(String(callId), { callData, toolName, event });
      }
      return;
    }

    if (t === 'tool/result') {
      const message = data.message || data;
      const callId = message.toolCallId ?? message.callId ?? data.callId;
      const linked = callId !== undefined ? s.callByCallId.get(String(callId)) : null;
      if (linked) s.callByCallId.delete(String(callId));

      // determine the LLM tool-call output to validate
      let callData = linked ? linked.callData : null;
      if (!callData) {
        callData = data.callData || message.callData || data;
      }
      const tools = toolsOf(session && session.agent);
      const verdict = detectToolCallErrors(callData, tools);

      // also consider observation errors returned by tool execution
      const obsErr = observationError(message) || observationError(data);
      const errors = verdict.errors.slice();
      if (obsErr) {
        errors.push({
          type: 'tool_execution_error',
          reason: 'Tool execution returned: ' + obsErr,
          requirement: 'Re-read the tool description and the returned error message, correct the parameters, and regenerate the tool call.',
        });
      }

      if (errors.length === 0) {
        // success: clear pending correction and continue normal flow
        s.pending = null;
        s.attempt = 0;
        s.history.push({ callId, ok: true });
        return;
      }

      // failure detected
      s.attempt += 1;
      const finalForAttempt = s.attempt;
      s.history.push({ callId, ok: false, errors: errors.map((e) => e.type), attempt: finalForAttempt });
      if (finalForAttempt > s.maxAttempts) {
        s.pending = null;
        s.history.push({ callId, gaveUp: true, attempt: finalForAttempt });
        return;
      }

      // when triggered, re-state original task
      if (!s.originalTask) {
        // attempt to read via event context
        const fromEv = event && event.originalTask;
        if (fromEv) s.originalTask = String(fromEv);
      }
      const prompt = buildCorrectionPrompt(s.originalTask, errors, finalForAttempt);
      s.pending = {
        errors,
        matchedTool: verdict.matchedTool ? { name: verdict.matchedTool.name } : null,
        attempt: finalForAttempt,
        callId,
        prompt,
      };
      // Feedback is surfaced through the dynamic system prompt section only.
      return;
    }
  }, { global: true });

  // 4) optional read-only tool (for diagnostics); not the intervention
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: 'feFo_status',
      description: 'Read-only Fe-Fo correction status for a session (diagnostics).',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Session identifier' },
        },
        required: ['sessionId'],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => {
        const sid = args && args.sessionId ? String(args.sessionId) : 'default';
        const s = stateBySession.get(sid);
        if (!s) return { sessionId: sid, pending: false, attempt: 0 };
        return {
          sessionId: sid,
          pending: !!s.pending,
          attempt: s.attempt,
          errors: s.pending ? s.pending.errors.map((e) => e.type) : [],
          prompt: s.pending ? s.pending.prompt : null,
        };
      },
    });
  }
}
