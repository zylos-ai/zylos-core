// null marks a query that the download endpoint does not accept.
export function attachmentThumbnailRequested(params) {
  if (params.size === 0) return false;
  return params.size === 1 && params.get('thumbnail') === 'true' ? true : null;
}
