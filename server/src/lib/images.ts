// Prepares car photos for the website.
import sharp from 'sharp'
import { badRequest } from './errors.ts'

/** Turns a photo into a WebP of at most 1280 pixels. This also removes hidden data such as location. */
export async function toWebp(photo: Buffer): Promise<Buffer> {
  try {
    return await sharp(photo, { limitInputPixels: 50_000_000 })
      .rotate() // Phones store the direction separately, so apply it before that data is removed
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer()
  } catch {
    throw badRequest('That photo could not be read. Try a different one.', 'file_type')
  }
}
