const string = { type: 'string' };
const nonempty = { ...string, minLength: 1 };
const boolean = { type: 'boolean' };
const oneOf = (...values) => ({ type: 'string', enum: values });
const array = items => ({ type: 'array', items });
const c4Ids = array({ type: 'integer' });
const extractionFields = { matter: string, text: string, source: string };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

function stageOneSchema(group) {
  return object({ groups: array(object({
    group, summary: { ...string, minLength: 1, maxLength: 600 },
    items: array({ anyOf: [
      object({ about: oneOf('work'), ...extractionFields,
        facets: { ...array(oneOf('outcome', 'decision', 'lesson')), minItems: 1 },
        reusable: boolean, from: oneOf('owner', 'other', 'agent'), c4_ids: c4Ids }),
      object({ about: oneOf('agent'), ...extractionFields, error_type: { ...string, minLength: 1 }, from: oneOf('owner', 'other') }),
      object({ about: oneOf('owner'), ...extractionFields }),
    ] }),
  })) });
}

export function stageOneBatchSchema(batchGroups) {
  return stageOneSchema(oneOf(...batchGroups.map(({ group }) => group)));
}

export const DREAM_RESULT_SCHEMAS = {
  stage1: stageOneSchema(string),
  stage2: object({
    diary: string,
    rule_candidates: array(object({ text: string, source: string, owner_stated: boolean, c4_ids: c4Ids,
      destination: oneOf('rules', 'preferences', 'skill') })),
    pages_changed: array(string), pages_created: array(string), skipped: array(object({ item: string, why: string })),
  }),
  tidy: object({
    merged: array(object({ keep: string, archive: string, why: string })),
    uncertain: array(object({ pages: array(string), why: string })),
    read_not_merged: array(object({ pages: array(string), why: string })),
    status_changes: array(object({ page: string, from: oneOf('active'), to: oneOf('active', 'paused', 'completed', 'abandoned', 'archived'), why: string })),
  }),
  ruleCleanup: object({ cleanup_candidates: array(object({
    category: oneOf('duplicate', 'superseded', 'shorten'),
    original: nonempty,
    replacement: string,
    reason: nonempty,
    owner_prediction: nonempty,
  })) }),
  condense: object({ header: string, body: { ...string, minLength: 1 } }),
};

function validate(schema, value, location) {
  if (schema.anyOf) {
    const variant = schema.anyOf.find(option => option.properties.about.enum.includes(value?.about));
    if (!variant) throw new Error(`${location}.about must be work, agent or owner`);
    validate(variant, value, location);
    return;
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${location} must be an object`);
    for (const [key, item] of Object.entries(schema.properties)) validate(item, value[key], `${location}.${key}`);
    if (Object.keys(value).some(key => !Object.hasOwn(schema.properties, key))) throw new Error(`${location} has unexpected fields`);
    return;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new Error(`${location} must be an array`);
    if (value.length < (schema.minItems ?? 0)) throw new Error(`${location} must not be empty`);
    for (const [index, item] of value.entries()) validate(schema.items, item, `${location}[${index}]`);
    return;
  }
  const validType = schema.type === 'integer' ? Number.isSafeInteger(value) : typeof value === schema.type;
  if (!validType || (schema.enum && !schema.enum.includes(value))) {
    throw new Error(`${location} must be ${schema.enum?.join(' or ') ?? schema.type}`);
  }
  if (typeof value === 'string' && ([...value].length > (schema.maxLength ?? Infinity) || value.trim().length < (schema.minLength ?? 0))) {
    throw new Error(`${location} has invalid length`);
  }
}

export function parseDreamResult(stage, answer, batchGroups) {
  let result;
  try { result = JSON.parse(answer); } catch { throw new Error('Return one valid JSON object'); }
  validate(DREAM_RESULT_SCHEMAS[stage], result, 'Result');
  if (stage === 'ruleCleanup') {
    for (const { category, original, replacement } of result.cleanup_candidates) {
      if (category === 'shorten' ? !replacement.trim() || replacement.length >= original.length : replacement !== '') {
        throw new Error('Cleanup requires a shorter nonempty rewrite or an empty deletion replacement');
      }
    }
  }
  if (batchGroups) {
    const allowedByGroup = new Map(batchGroups.map(({ group, ids }) => [group, new Set(ids)]));
    // Validate membership separately from the model schema so retries can name every mismatch.
    const missing = new Set(allowedByGroup.keys());
    const extra = [];
    for (const { group } of result.groups) {
      if (!missing.delete(group)) extra.push(group);
    }
    if (missing.size || extra.length) {
      throw new Error(`Return each input group exactly once. Missing groups: ${JSON.stringify([...missing])}. Extra groups (including duplicates): ${JSON.stringify(extra)}`);
    }
    for (const { group, items } of result.groups) {
      const allowed = allowedByGroup.get(group);
      for (const item of items) {
        if (item.about === 'work') item.c4_ids = item.c4_ids.filter(id => allowed.has(id));
      }
    }
  }
  return result;
}
