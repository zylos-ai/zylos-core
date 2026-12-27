const STAGE_TWO_BYTES = 512 * 1024;

export function groupCompletedRecords(records) {
  const groups = new Map();
  for (const record of records) {
    if (!groups.has(record.group)) groups.set(record.group, []);
    groups.get(record.group).push(record);
  }
  return [...groups.values()];
}

// Test the fully rendered payload, including headers, candidate hints and indexes.
export function takeStageTwoBatch(groups, render) {
  const fits = records => Buffer.byteLength(render(records)) <= STAGE_TWO_BYTES;
  const { records: first, exclusive } = groups[0];
  if (!fits(first)) {
    let count = 1;
    while (count < first.length && fits(first.slice(0, count + 1))) count++;
    const remaining = first.slice(count);
    if (remaining.length) groups[0] = { records: remaining, exclusive: true };
    else groups.shift();
    return first.slice(0, count);
  }
  const records = [...first];
  let count = 1;
  while (!exclusive && count < groups.length && !groups[count].exclusive && fits(records.concat(groups[count].records))) {
    records.push(...groups[count++].records);
  }
  groups.splice(0, count);
  return records;
}

export function halveStageTwoBatch(records) {
  const groups = groupCompletedRecords(records);
  if (groups.length === 1) {
    const middle = Math.ceil(records.length / 2);
    return [records.slice(0, middle), records.slice(middle)];
  }
  const middle = Math.ceil(groups.length / 2);
  return [groups.slice(0, middle).flat(), groups.slice(middle).flat()];
}
