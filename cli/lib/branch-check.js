/**
 * Record a failed branch download without changing `--check` exit semantics.
 * The version lookup is allowed to fail in branch mode, but once the branch
 * download also fails there is no branch version to compare with the install.
 */
export function failBranchDownload(result, message) {
  result.success = false;
  result.error = 'download_failed';
  result.message = message || 'Could not download the requested branch.';
  return result;
}

export function formatBranchCheckFailure(component, branch, result) {
  const detail = result.message || result.error || 'Unknown download error';
  return `${component} could not be checked against branch ${branch}: ${detail}`;
}
