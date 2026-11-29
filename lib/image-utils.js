'use strict';

const fs = require('fs');
const path = require('path');
const { log } = require('./config');

function normalizeImageMimeType(mime) {
  if (!mime) return 'image/png';
  let m = mime.toLowerCase().trim();
  if (m === 'image/jpg') m = 'image/jpeg';
  return m;
}

async function extractImageBlock(part, baseCwd) {
  if (!part) return null;

  // 1. Direct ACP / standard image object: { type: 'image', data, mimeType }
  if (part.type === 'image' && typeof part.data === 'string') {
    const mime = normalizeImageMimeType(part.mimeType || part.media_type);
    return { type: 'image', data: part.data, mimeType: mime };
  }

  // 2. Anthropic format: { type: 'image', source: { type: 'base64', media_type, data } }
  if (part.type === 'image' && part.source && part.source.type === 'base64' && typeof part.source.data === 'string') {
    const mime = normalizeImageMimeType(part.source.media_type);
    return { type: 'image', data: part.source.data, mimeType: mime };
  }

  // 3. OpenAI / AI SDK format: { type: 'image_url', image_url: ... } or { type: 'image', image: ... }
  let url = '';
  if (part.type === 'image_url') {
    if (typeof part.image_url === 'string') {
      url = part.image_url;
    } else if (part.image_url && typeof part.image_url.url === 'string') {
      url = part.image_url.url;
    }
  } else if (part.type === 'image' && typeof part.image === 'string') {
    url = part.image;
  } else if (typeof part === 'string' && (part.startsWith('data:image/') || part.startsWith('http://') || part.startsWith('https://'))) {
    url = part;
  }

  if (url) {
    if (url.startsWith('data:')) {
      const match = url.match(/^data:([^;]+);base64,(.+)$/s);
      if (match) {
        const mime = normalizeImageMimeType(match[1]);
        return { type: 'image', data: match[2], mimeType: mime };
      }
    } else if (url.startsWith('file://')) {
      const filePath = url.replace(/^file:\/\//, '');
      try {
        if (fs.existsSync(filePath)) {
          const ext = path.extname(filePath).toLowerCase();
          const extMap = {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.webp': 'image/webp',
            '.gif': 'image/gif',
            '.svg': 'image/svg+xml'
          };
          const mime = extMap[ext] || 'image/png';
          const data = fs.readFileSync(filePath).toString('base64');
          return { type: 'image', data, mimeType: mime };
        }
      } catch (e) {
        log(`Warning: Failed to read local file (${filePath}):`, e.message);
      }
    } else if (url.startsWith('http://') || url.startsWith('https://')) {
      try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (resp.ok) {
          const arrayBuffer = await resp.arrayBuffer();
          const data = Buffer.from(arrayBuffer).toString('base64');
          const mime = normalizeImageMimeType(resp.headers.get('content-type')?.split(';')[0]);
          return { type: 'image', data, mimeType: mime };
        }
      } catch (err) {
        log(`Warning: Failed to fetch image URL (${url}):`, err.message);
      }
    } else if (baseCwd) {
      const resolvedPath = path.isAbsolute(url) ? url : path.join(baseCwd, url);
      try {
        if (fs.existsSync(resolvedPath)) {
          const ext = path.extname(resolvedPath).toLowerCase();
          const extMap = {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.webp': 'image/webp',
            '.gif': 'image/gif',
            '.svg': 'image/svg+xml'
          };
          const mime = extMap[ext] || 'image/png';
          const data = fs.readFileSync(resolvedPath).toString('base64');
          return { type: 'image', data, mimeType: mime };
        }
      } catch (e) {
        log(`Warning: Failed to read relative file (${resolvedPath}):`, e.message);
      }
    }
  }

  return null;
}

module.exports = {
  normalizeImageMimeType,
  extractImageBlock
};
