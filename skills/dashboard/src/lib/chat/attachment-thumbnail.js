import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';

export const ATTACHMENT_THUMBNAIL_SUFFIX = '.thumb';

export function createAttachmentThumbnailReader(loadSharp = () => import('sharp')) {
  let sharpModule;

  return async function openAttachmentThumbnail(originalPath) {
    const cachePath = originalPath + ATTACHMENT_THUMBNAIL_SUFFIX;
    let temporary;
    try {
      try {
        return await fs.open(cachePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if (error.code !== 'ENOENT') return null;
      }

      sharpModule ??= Promise.resolve().then(loadSharp).then(module => module.default).catch(() => {
        console.warn('[dashboard] sharp could not be loaded. Attachment thumbnails are unavailable.');
        return null;
      });
      const sharp = await sharpModule;
      if (!sharp) return null;
      const thumbnail = await sharp(originalPath, { pages: 1 })
        .autoOrient()
        .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
        .webp()
        .toBuffer();
      temporary = `${cachePath}.${randomUUID()}.part`;
      await fs.writeFile(temporary, thumbnail, { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, cachePath);
      temporary = undefined;
      // Deletion removes the original before its thumbnail. If deletion
      // finished during generation, discard the thumbnail published after it.
      try {
        await fs.access(originalPath);
      } catch {
        await fs.unlink(cachePath).catch(() => {});
        return null;
      }
      return await fs.open(cachePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return null;
    } finally {
      if (temporary) await fs.unlink(temporary).catch(() => {});
    }
  };
}
