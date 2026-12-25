export function foldInferenceUsage(records, cacheFields = []) {
  if (!records?.length) throw new Error('Missing inference usage');
  let input = 0;
  let output = 0;
  for (const { usage } of records) {
    if (![usage.input_tokens, usage.output_tokens].every(value => Number.isSafeInteger(value) && value >= 0)) {
      throw new Error('Invalid inference usage');
    }
    input += usage.input_tokens;
    for (const field of cacheFields) input += usage[field] ?? 0;
    output += usage.output_tokens;
    if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) throw new Error('Inference usage overflow');
  }
  return { input_tokens: input, output_tokens: output };
}

export function renderInferenceMessages(messages) {
  const singleUser = messages.length === 1 && messages[0].role === 'user';
  return messages.map(({ role, parts }) => {
    const text = parts.map(part => part.type === 'text' ? part.text : `[image ${part.index}]`).join('\n');
    return singleUser ? text : `${role === 'user' ? 'User' : 'Assistant'}: ${text}`;
  }).join('\n\n');
}
