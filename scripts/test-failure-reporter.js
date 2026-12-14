import path from 'node:path';

const MAX_FAILURES = 5;
const MAX_FIELD_LENGTH = 160;
const errorCodes = new Map([
  ['ERR_ASSERTION', 'Assertion failed'],
  ['ERR_MODULE_NOT_FOUND', 'Module could not be loaded'],
  ['MODULE_NOT_FOUND', 'Module could not be loaded'],
  ['ENOENT', 'Required file or executable was missing'],
  ['EACCES', 'Permission denied'],
  ['EPERM', 'Operation was not permitted'],
  ['EADDRINUSE', 'Address already in use'],
  ['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'Child process exceeded its output buffer'],
]);
const failureTypes = new Map([
  ['testTimeoutFailure', 'Test timed out'],
  ['cancelledByParent', 'Test cancelled by its parent'],
  ['hookFailed', 'Test hook failed'],
  ['uncaughtException', 'Uncaught exception'],
  ['unhandledRejection', 'Unhandled promise rejection'],
]);

function escapeData(value) {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function escapeProperty(value) {
  return escapeData(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
}

function limit(value) {
  return value.length > MAX_FIELD_LENGTH ? `${value.slice(0, MAX_FIELD_LENGTH - 3)}...` : value;
}

function relativeFile(root, file) {
  if (typeof file !== 'string') return '';
  const relative = path.relative(root, path.resolve(root, file));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return '';
  return relative.replaceAll(path.sep, '/');
}

function testName(name) {
  if (typeof name !== 'string') return 'Unnamed test';
  return limit(name.split(/[\r\n]/, 1)[0]
    .replace(/\b[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)/g, '[environment]')
    .replace(/(^|[\s("'`=])(?:file:\/\/\/|[A-Za-z]:[\\/]|\/)[^\s"'`,;)]+/g, '$1[path]')
    .trim()) || 'Unnamed test';
}

function errorSummary(error, failureType, file, root) {
  // Error messages can embed assertion values or a child process's output.
  // Only publish predefined descriptions and the validated deletion-policy location.
  if (error?.code === 'ERR_ASSERTION' && file === 'test/owned-tree-deletion-policy.test.js') {
    const violation = /^([\w./-]+):(\d+): direct removal is forbidden:/.exec(error.message);
    if (violation && relativeFile(root, violation[1]) === violation[1]) {
      return limit(`Direct removal is forbidden at ${violation[1]}:${violation[2]}`);
    }
  }
  const description = errorCodes.get(error?.code);
  if (description) return `${description} (${error.code})`;
  if (error instanceof SyntaxError) return 'Syntax error';
  if (error instanceof TypeError) return 'Type error';
  return failureTypes.get(failureType) ?? 'Test failed. See the job log for details.';
}

export default async function* report(source) {
  const root = process.cwd();
  let failures = 0;
  const entries = [];
  for await (const { type, data } of source) {
    if (type !== 'test:fail') continue;
    const failure = data.details.error;
    // Suite failures duplicate the failed test events that precede them.
    if (failure?.failureType === 'subtestsFailed') continue;
    failures++;
    if (entries.length >= MAX_FAILURES) continue;
    const file = relativeFile(root, data.file);
    const place = file ? `${limit(file)}:${data.line || 1}` : 'Unknown test file';
    const fileFailure = file && (data.name === data.file || data.name === file);
    const name = fileFailure ? 'Test file' : testName(data.name);
    const error = fileFailure ? 'Test file exited before completing'
      : errorSummary(failure?.cause ?? failure, failure?.failureType, file, root);
    entries.push({ file, message: `${place} | ${name} | ${error}` });
  }
  if (!failures) return;

  const messages = entries.map(entry => entry.message);
  if (failures > entries.length) messages.push(`${failures - entries.length} additional failures omitted.`);
  const firstFile = entries[0].file;
  const location = failures === 1 && firstFile && firstFile.length <= MAX_FIELD_LENGTH
    ? `,file=${escapeProperty(firstFile)}` : '';
  yield `\n::error title=Node test failures${location}::${escapeData(messages.join('\n'))}\n`;
}
