const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const sharp = require('sharp');
const { createClient } = require('@supabase/supabase-js');
const { PDFDocument, PDFName, PDFNumber } = require('pdf-lib');

const env = fs.readFileSync('.env.local', 'utf8');
const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=([^\r\n]+)/)?.[1]?.trim();
const key = env.match(/SUPABASE_SERVICE_ROLE_KEY=([^\r\n]+)/)?.[1]?.trim();

if (!url || !key) {
  console.error('Missing Supabase URL or service role key in .env.local');
  process.exit(1);
}

const supabase = createClient(url, key);

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const SKIP_BUCKETS = new Set(['admission-applications']); // Never alter private student uploads

async function listAllObjects(bucket, prefix = '') {
  const out = [];
  let offset = 0;
  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit: 1000, offset });
    if (error || !data || data.length === 0) break;
    for (const item of data) {
      if (item.name === '.emptyFolderPlaceholder') continue;
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) {
        out.push(...(await listAllObjects(bucket, fullPath)));
      } else {
        out.push({
          bucket,
          path: fullPath,
          size: item.metadata?.size || 0,
          mime: item.metadata?.mimetype || '',
          cacheControl: item.metadata?.cacheControl || '',
        });
      }
    }
    if (data.length < 1000) break;
    offset += 1000;
  }
  return out;
}

async function compressImageBuffer(buf, ext, maxDim) {
  const pipeline = sharp(buf, { failOn: 'none' }).rotate().resize({
    width: maxDim,
    height: maxDim,
    fit: 'inside',
    withoutEnlargement: true,
  });

  if (ext === '.png') {
    try {
      return await pipeline.png({ palette: true, quality: 76, compressionLevel: 9 }).toBuffer();
    } catch {
      return await sharp(buf, { failOn: 'none' })
        .rotate()
        .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
        .png({ compressionLevel: 9 })
        .toBuffer();
    }
  }
  if (ext === '.webp') {
    return await pipeline.webp({ quality: 75 }).toBuffer();
  }
  return await pipeline.jpeg({ quality: 75, mozjpeg: true }).toBuffer();
}

function isDigitallySignedPdf(buf, filePath) {
  if (/digitally[-_]?signed/i.test(filePath)) return true;
  const ascii = buf.toString('latin1');
  return ascii.includes('/ByteRange') && ascii.includes('/Type/Sig');
}

async function compressPdfBuffer(buf, filePath) {
  if (isDigitallySignedPdf(buf, filePath)) {
    return { buffer: buf, changed: false, skippedReason: 'digitally-signed' };
  }

  const isBigBook = buf.length > 30 * 1024 * 1024;
  const isNewsletter = /newsletter|accolade/i.test(filePath) || buf.length > 5 * 1024 * 1024;
  const maxDim = isBigBook ? 880 : isNewsletter ? 950 : 1400;
  const quality = isBigBook ? 50 : isNewsletter ? 54 : 72;

  const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
  const targets = [];

  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!obj.dict) continue;
    const subtype = obj.dict.get(PDFName.of('Subtype'))?.toString();
    if (subtype !== '/Image') continue;
    const filter = obj.dict.get(PDFName.of('Filter'))?.toString() || '';
    const len = obj.contents?.length || 0;
    if (len < 4000) continue;

    if (filter.includes('DCTDecode')) {
      targets.push({ kind: 'dct', obj, filter, len });
    } else if (filter === '/FlateDecode' || filter === '[ /FlateDecode ]') {
      const w = obj.dict.get(PDFName.of('Width'))?.numberValue?.();
      const h = obj.dict.get(PDFName.of('Height'))?.numberValue?.();
      const cs = obj.dict.get(PDFName.of('ColorSpace'))?.toString() || '';
      const bpc = obj.dict.get(PDFName.of('BitsPerComponent'))?.numberValue?.() ?? 8;
      const hasMask = obj.dict.has(PDFName.of('SMask')) || obj.dict.has(PDFName.of('ImageMask'));
      const hasDecodeParms = obj.dict.has(PDFName.of('DecodeParms'));
      if (!hasMask && !hasDecodeParms && bpc === 8 && w > 250 && h > 250 && (cs === '/DeviceRGB' || cs === '/DeviceGray')) {
        targets.push({ kind: 'flate', obj, w, h, ch: cs === '/DeviceGray' ? 1 : 3, len });
      }
    }
  }

  let replaced = 0;
  const BATCH = 12;
  for (let i = 0; i < targets.length; i += BATCH) {
    await Promise.all(
      targets.slice(i, i + BATCH).map(async (t) => {
        try {
          let comp = null;
          if (t.kind === 'dct') {
            const raw = t.filter.includes('FlateDecode')
              ? zlib.inflateSync(Buffer.from(t.obj.contents))
              : Buffer.from(t.obj.contents);
            const meta = await sharp(raw).metadata();
            const w = meta.width || 0;
            const h = meta.height || 0;
            if (!w || !h) return;
            const dim = Math.min(Math.max(w, h), maxDim);
            comp = await sharp(raw)
              .resize({ width: dim, height: dim, fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality, mozjpeg: true })
              .toBuffer();
          } else {
            const pixels = zlib.inflateSync(Buffer.from(t.obj.contents));
            if (pixels.length !== t.w * t.h * t.ch) return;
            const dim = Math.min(Math.max(t.w, t.h), maxDim);
            comp = await sharp(pixels, { raw: { width: t.w, height: t.h, channels: t.ch } })
              .resize({ width: dim, height: dim, fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality, mozjpeg: true })
              .toBuffer();
          }

          if (comp && comp.length < t.len * 0.9) {
            const nm = await sharp(comp).metadata();
            t.obj.contents = new Uint8Array(comp);
            t.obj.dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
            t.obj.dict.delete(PDFName.of('DecodeParms'));
            t.obj.dict.set(PDFName.of('Width'), PDFNumber.of(nm.width));
            t.obj.dict.set(PDFName.of('Height'), PDFNumber.of(nm.height));
            t.obj.dict.set(PDFName.of('Length'), PDFNumber.of(comp.length));
            replaced++;
          }
        } catch {
          // Leave unreadable stream intact
        }
      })
    );
  }

  if (replaced === 0) return { buffer: buf, changed: false };
  const newBytes = Buffer.from(await doc.save({ useObjectStreams: true }));
  await PDFDocument.load(newBytes, { ignoreEncryption: true }); // Integrity check

  return {
    buffer: newBytes.length < buf.length * 0.94 ? newBytes : buf,
    changed: newBytes.length < buf.length * 0.94,
  };
}

async function processObject(item) {
  const ext = path.extname(item.path).toLowerCase();
  const needsCacheUpgrade = !String(item.cacheControl).includes('31536000');
  const isImage = IMAGE_EXTS.has(ext);
  const isPdf = ext === '.pdf' || item.mime.includes('pdf');

  const canShrinkImage = isImage && item.size > 80 * 1024;
  const canShrinkPdf = isPdf && item.size > 150 * 1024;

  if (!needsCacheUpgrade && !canShrinkImage && !canShrinkPdf) {
    return { status: 'skipped-already-optimal', orig: item.size, next: item.size };
  }

  const { data: blob, error: dlErr } = await supabase.storage.from(item.bucket).download(item.path);
  if (dlErr || !blob) {
    return { status: 'download-error', error: dlErr?.message, orig: item.size, next: item.size };
  }

  const origBuf = Buffer.from(await blob.arrayBuffer());
  let outBuf = origBuf;
  let contentType = item.mime || (isPdf ? 'application/pdf' : 'application/octet-stream');
  let recompressed = false;

  if (canShrinkImage) {
    try {
      const maxDim = item.bucket === 'hero' ? 1600 : 1400;
      const comp = await compressImageBuffer(origBuf, ext, maxDim);
      if (comp.length < origBuf.length * 0.92) {
        outBuf = comp;
        recompressed = true;
      }
      if (ext === '.png') contentType = 'image/png';
      else if (ext === '.webp') contentType = 'image/webp';
      else contentType = 'image/jpeg';
    } catch {
      // keep original
    }
  } else if (canShrinkPdf) {
    try {
      const res = await compressPdfBuffer(origBuf, item.path);
      if (res.changed) {
        outBuf = res.buffer;
        recompressed = true;
      }
      contentType = 'application/pdf';
    } catch {
      // keep original
    }
  }

  if (!recompressed && !needsCacheUpgrade) {
    return { status: 'kept-optimal', orig: origBuf.length, next: origBuf.length };
  }

  const { error: upErr } = await supabase.storage.from(item.bucket).upload(item.path, outBuf, {
    contentType,
    cacheControl: '31536000',
    upsert: true,
  });

  if (upErr) {
    return { status: 'upload-error', error: upErr.message, orig: origBuf.length, next: origBuf.length };
  }

  return {
    status: recompressed ? 'compressed+cached' : 'cache-header-updated',
    orig: origBuf.length,
    next: outBuf.length,
  };
}

async function main() {
  console.log('=== OPTIMIZING ALL STORAGE ASSETS ON:', url, '===');
  const { data: buckets, error } = await supabase.storage.listBuckets();
  if (error) throw error;

  const allItems = [];
  for (const b of buckets) {
    if (SKIP_BUCKETS.has(b.id)) continue;
    allItems.push(...(await listAllObjects(b.id)));
  }

  console.log(`Found ${allItems.length} public assets across buckets.`);
  let totalOrig = 0;
  let totalNext = 0;
  let compressedCount = 0;
  let cacheUpdatedCount = 0;
  let errors = 0;

  const CONCURRENCY = 4;
  for (let i = 0; i < allItems.length; i += CONCURRENCY) {
    const batch = allItems.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (item) => {
        const res = await processObject(item);
        return { item, res };
      })
    );

    for (const { item, res } of results) {
      totalOrig += res.orig;
      totalNext += res.next;
      if (res.status === 'compressed+cached') {
        compressedCount++;
        const savedPct = ((1 - res.next / res.orig) * 100).toFixed(1);
        console.log(`  [SHRUNK -${savedPct}%] [${item.bucket}] ${item.path} (${Math.round(res.orig / 1024)} KB -> ${Math.round(res.next / 1024)} KB)`);
      } else if (res.status === 'cache-header-updated') {
        cacheUpdatedCount++;
      } else if (res.status.endsWith('error')) {
        errors++;
        console.log(`  [ERR] [${item.bucket}] ${item.path}: ${res.error}`);
      }
    }

    if ((i + CONCURRENCY) % 40 === 0 || i + CONCURRENCY >= allItems.length) {
      console.log(`Progress: ${Math.min(i + CONCURRENCY, allItems.length)}/${allItems.length} | Current total: ${(totalNext / 1024 / 1024).toFixed(2)} MB (orig ${(totalOrig / 1024 / 1024).toFixed(2)} MB)`);
    }
  }

  console.log('\n=================================================');
  console.log('=== STORAGE OPTIMIZATION COMPLETE ===');
  console.log(`Files processed: ${allItems.length}`);
  console.log(`Compressed & cached (1 yr): ${compressedCount}`);
  console.log(`Cache header upgraded to 1 yr: ${cacheUpdatedCount}`);
  console.log(`Errors: ${errors}`);
  console.log(`Original size: ${(totalOrig / 1024 / 1024).toFixed(2)} MB`);
  console.log(`Optimized size: ${(totalNext / 1024 / 1024).toFixed(2)} MB`);
  console.log(`TOTAL SAVED: ${((totalOrig - totalNext) / 1024 / 1024).toFixed(2)} MB (-${((1 - totalNext / totalOrig) * 100).toFixed(1)}%)`);
  console.log('=================================================');
}

main();
