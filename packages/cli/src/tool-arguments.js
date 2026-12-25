// Checks the arguments of an MCP tool call against the input schema that the tool declares.

import { EXIT_CODES, PlaygroundError, formatJsonPointer } from '@cms-playground/core';

function typeOf(value) {
  if (value === null) {
    return 'null';
  }
  return Array.isArray(value) ? 'array' : typeof value;
}

function matchesType(value, type) {
  return type === 'integer' ? Number.isInteger(value) : typeOf(value) === type;
}

function findViolation(schema, value, path = []) {
  const types = (schema.oneOf ?? [schema]).map(({ type }) => type);
  if (!types.some((type) => matchesType(value, type))) {
    return { path, reason: `expected ${types.join(' or ')}, got ${typeOf(value)}` };
  }
  if (schema.enum && !schema.enum.includes(value)) {
    return { path, reason: `expected one of: ${schema.enum.join(', ')}` };
  }
  if (typeof value === 'number') {
    if (value < schema.minimum) {
      return { path, reason: `expected at least ${schema.minimum}` };
    }
    if (value > schema.maximum) {
      return { path, reason: `expected at most ${schema.maximum}` };
    }
  }

  if (typeof value !== 'object') {
    return null;
  }
  for (const [key, entry] of Object.entries(value)) {
    const entryPath = [...path, key];
    const entrySchema = Array.isArray(value)
      ? schema.items
      : Object.hasOwn(schema.properties ?? {}, key)
        ? schema.properties[key]
        : schema.additionalProperties;
    const violation = entrySchema
      ? findViolation(entrySchema, entry, entryPath)
      : { path: entryPath, reason: 'unknown argument' };
    if (violation) {
      return violation;
    }
  }
  return null;
}

/**
 * Returns the arguments of a tool call, without the ones set to null.
 * Throws when an argument does not match the schema. Missing required arguments
 * are left to the tools, which answer with their own error codes and suggestions.
 */
export function parseToolArguments({ name, inputSchema }, rawArgs) {
  const args =
    typeOf(rawArgs) === 'object'
      ? Object.fromEntries(Object.entries(rawArgs).filter(([, value]) => value !== null))
      : rawArgs;

  const violation = findViolation(inputSchema, args);
  if (violation) {
    const pointer = formatJsonPointer(...violation.path);
    throw new PlaygroundError(`Invalid arguments for ${name}${pointer && ` at ${pointer}`}: ${violation.reason}.`, {
      code: 'invalid_option',
      exitCode: EXIT_CODES.VALIDATION,
      pointer,
      suggestions: [`Supported arguments: ${Object.keys(inputSchema.properties).join(', ') || 'none'}.`],
    });
  }
  return args;
}
