import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

const xmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const xmlCharacters = Object.fromEntries(Object.entries(xmlEntities).map(([character, entity]) => [entity, character]));

function decodeXml(value) {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, entity => {
    if (xmlCharacters[entity]) return xmlCharacters[entity];
    const hex = entity.startsWith('&#x');
    const code = Number.parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code) : entity;
  });
}

function attachmentSuffixStart(content) {
  const close = '</current-message>';
  const index = content.lastIndexOf(close);
  return index === -1 ? content.length : index + close.length;
}

async function hostAttachmentPath(root, component, sandboxPath) {
  const prefix = [`/zylos/components/${component}/`, '/zylos/data/'].find(item => sandboxPath.startsWith(item));
  if (!prefix || sandboxPath.split('/').includes('..')) return null;
  const relative = sandboxPath.slice(prefix.length);
  if (!relative.startsWith('media/')) return null;
  try {
    const componentData = path.join(await realpath(root), 'components', component);
    const candidate = path.join(componentData, relative);
    const info = await lstat(candidate);
    if (!info.isFile() || info.nlink !== 1) return null;
    const resolved = await realpath(candidate);
    return resolved.startsWith(path.join(componentData, 'media') + path.sep) ? resolved : null;
  } catch {
    return null;
  }
}

export async function rewriteInboundAttachments(content, root, component) {
  const start = attachmentSuffixStart(content);
  const suffix = content.slice(start);
  const segments = suffix.split(/((?:^|\s)---- (?:file|image):[ \t]+)/);
  for (let i = 1; i < segments.length; i += 2) {
    const original = segments[i + 1];
    const encodedPath = original.trimEnd();
    const sandboxPath = decodeXml(encodedPath);
    const hostPath = /[\r\n]/.test(sandboxPath) ? null : await hostAttachmentPath(root, component, sandboxPath);
    const trailingWhitespace = original.slice(encodedPath.length);
    if (hostPath) {
      segments[i + 1] = hostPath.replace(/[&<>"']/g, character => xmlEntities[character]) + trailingWhitespace;
    } else {
      const marker = segments[i];
      segments[i] = marker.slice(0, marker.indexOf('----')) +
        "---- attachment rejected: not a file in the component's media directory";
      segments[i + 1] = trailingWhitespace;
    }
  }
  return content.slice(0, start) + segments.join('');
}
