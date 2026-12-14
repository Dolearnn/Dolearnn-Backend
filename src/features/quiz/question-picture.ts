import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { Resvg } from '@resvg/resvg-js';
import { env } from '../../config/env';

/*
 * Gets a question's diagram ready for the AI model. Diagrams live on the
 * website under /question-images/; the model reads JPG, PNG, GIF and WebP, so
 * our own SVG drawings are turned into PNG first.
 */
export type PictureBlock = Anthropic.Beta.BetaImageBlockParam;

const FETCH_TIMEOUT_MS = 8_000;
const MAX_BYTES = 4 * 1024 * 1024;
const PNG_WIDTH = 900;

// The server has no fonts of its own, so labels would vanish without this one.
// DejaVu Sans has the Greek letters and raised and lowered digits we use.
let fontFile: string | null = null;
function labelFont() {
  fontFile ??= path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf', 'DejaVuSans.ttf');
  return fontFile;
}

export function svgToPng(svg: string): Buffer {
  return new Resvg(svg, {
    background: 'white',
    fitTo: { mode: 'width', value: PNG_WIDTH },
    font: { fontFiles: [labelFont()], loadSystemFonts: false, defaultFontFamily: 'DejaVu Sans' },
  })
    .render()
    .asPng();
}

type MediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

// Read from the file itself: some collected pictures have the wrong extension.
export function pictureType(bytes: Buffer): MediaType | 'svg' | null {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (/^\uFEFF?\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)?<svg[\s>]/.test(bytes.subarray(0, 2000).toString('utf8'))) return 'svg';
  return null;
}

export function toPictureBlock(bytes: Buffer): PictureBlock | null {
  const type = pictureType(bytes);
  if (!type) return null;
  const data = (type === 'svg' ? svgToPng(bytes.toString('utf8')) : bytes).toString('base64');
  return { type: 'image', source: { type: 'base64', media_type: type === 'svg' ? 'image/png' : type, data } };
}

/** The diagram as the model takes it, or null (and a log line) if it cannot be read. */
export async function loadQuestionPicture(imageUrl: string): Promise<PictureBlock | null> {
  // An outside address an admin typed in is fetched by the AI service, never by our server.
  if (!imageUrl.startsWith('/question-images/')) {
    return /^https:\/\//i.test(imageUrl) ? { type: 'image', source: { type: 'url', url: imageUrl } } : null;
  }
  try {
    const response = await fetch(new URL(imageUrl, env.FRONTEND_URL), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`status ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw new Error(`${bytes.length} bytes is too large`);
    const block = toPictureBlock(bytes);
    if (!block) throw new Error('not a picture');
    return block;
  } catch (error) {
    console.error(`Could not load diagram ${imageUrl} for the AI`, error instanceof Error ? error.message : error);
    return null;
  }
}
