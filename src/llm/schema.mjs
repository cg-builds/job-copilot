// Shared pieces for the model clients: the error type, reply parsing, and a validator for the
// small part of JSON Schema our schemas use (so no validator dependency is needed).

export class LlmError extends Error {
  // kind: unavailable | model_missing | timeout | no_key | api | refused | truncated | invalid_reply
  constructor(message, { kind, raw = null, details = [] } = {}) {
    super(message);
    this.name = 'LlmError';
    this.kind = kind;
    this.raw = raw;
    this.details = details;
  }
}

export function validate(schema, value, path = '$') {
  const errors = [];
  check(schema, value, path, errors);
  return errors;
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(type, value) {
  const actual = typeOf(value);
  return type === actual || (type === 'number' && actual === 'integer');
}

function check(schema, value, path, errors) {
  if (schema.anyOf) {
    if (!schema.anyOf.some((option) => validate(option, value, path).length === 0)) {
      errors.push(`${path}: does not match any allowed shape`);
    }
    return;
  }
  if (schema.type !== undefined) {
    const types = [].concat(schema.type);
    if (!types.some((t) => matchesType(t, value))) {
      errors.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
      return;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: must be at most ${schema.maximum}`);
  }
  if (typeof value === 'string' && schema.minLength !== undefined && value.trim().length < schema.minLength) {
    errors.push(`${path}: must have at least ${schema.minLength} characters`);
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => check(schema.items, item, `${path}[${i}]`, errors));
  }
  if (typeOf(value) === 'object') {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: missing`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) check(schema.properties[key], item, `${path}.${key}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${path}.${key}: not allowed`);
    }
  }
}

// Returns { data, errors }; errors is empty when the text is JSON that matches the schema.
export function parseReply(text, schema) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { data: null, errors: [`not valid JSON (${err.message})`] };
  }
  return { data, errors: validate(schema, data) };
}

// Claude's structured output rejects numeric and length limits, so they are removed before
// sending and still enforced locally by validate().
const CLAUDE_UNSUPPORTED = new Set(['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'multipleOf']);

export function forClaude(schema) {
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (CLAUDE_UNSUPPORTED.has(key)) continue;
    if (key === 'properties') {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, s]) => [name, forClaude(s)]));
    } else if (key === 'items') {
      out.items = forClaude(value);
    } else if (key === 'anyOf') {
      out.anyOf = value.map(forClaude);
    } else {
      out[key] = value;
    }
  }
  return out;
}

// Reads a response body as JSON, or null when it is not JSON.
export async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
