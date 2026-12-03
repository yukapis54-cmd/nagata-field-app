'use strict';

const photoLog = (() => {
  const pageWidth = 1240;
  const pageHeight = 1819;
  const fontFamily = '"Hiragino Sans", "Yu Gothic", "Noto Sans CJK JP", sans-serif';
  const layouts = { 2: [1, 2], 4: [2, 2], 6: [2, 3] };
  const emptyMessage = '絞り込み条件に合う写真がありません。';

  function floorOrder(floor) {
    const value = floor.normalize('NFKC').trim().toUpperCase();
    const basement = /^B(\d+)F?$/.exec(value);
    if (basement) return -Number(basement[1]);
    if (/^[+-]?\d+(?:\.\d+)?(?:F|階)?$/.test(value)) return Number.parseFloat(value);
    return value === '屋上' || value === 'RF' ? Infinity : NaN;
  }

  function sortPhotos(photos) {
    return [...photos].sort((a, b) => {
      const first = floorOrder(a.floor);
      const second = floorOrder(b.floor);
      return Number.isNaN(first) - Number.isNaN(second)
        || (first === second ? 0 : first - second)
        || Date.parse(a.takenAt) - Date.parse(b.takenAt)
        || a.id - b.id;
    });
  }

  function filename(photos, date = new Date()) {
    const sites = new Set(photos.map(photo => photo.site));
    const site = sites.size === 1 ? sites.values().next().value : '全件';
    return `${safeName(site)}_写真台帳_${day(date)}.pdf`;
  }

  function caption(photo) {
    const timestamp = photo.timestamp || localTimestamp(new Date(photo.takenAt));
    return [`${photo.site} / ${photo.floor}`, timestamp.slice(0, 16).replaceAll('-', '/'),
      `連番 ${sequenceLabel(photo.sequence)}  ${photo.filename}`];
  }

  function describe(photos, perPage) {
    if (!photos.length) return { message: emptyMessage, pageCount: 0 };
    const [columns, rows] = layouts[perPage] || layouts[6];
    const ordered = sortPhotos(photos);
    const dates = photos.map(photo => caption(photo)[1].slice(0, 10)).sort();
    const sites = new Set(photos.map(photo => photo.site));
    const site = sites.size === 1 ? sites.values().next().value : '複数現場';
    const period = `${dates[0]} 〜 ${dates.at(-1)}`;
    return { ordered, columns, rows, pageCount: Math.ceil(photos.length / (columns * rows)),
      header: ['写真台帳', site, `${period}  /  ${photos.length}枚`] };
  }

  function drawLines(context, value, x, y, width, maxLines, lineHeight) {
    const lines = [''];
    for (const character of value.replace(/\s/g, ' ')) {
      const line = lines.at(-1);
      if (context.measureText(line + character).width <= width) {
        lines[lines.length - 1] += character;
      } else if (lines.length < maxLines) {
        lines.push(character);
      } else {
        let shortened = line;
        while (shortened && context.measureText(shortened + '…').width > width) {
          shortened = Array.from(shortened).slice(0, -1).join('');
        }
        lines[lines.length - 1] = shortened + '…';
        break;
      }
    }
    lines.forEach((line, index) => context.fillText(line, x, y + index * lineHeight));
  }

  async function drawPhoto(context, blob, x, y, width, height) {
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight,
        900 / Math.max(image.naturalWidth, image.naturalHeight));
      const drawWidth = Math.max(1, Math.round(image.naturalWidth * scale));
      const drawHeight = Math.max(1, Math.round(image.naturalHeight * scale));
      context.drawImage(image, Math.round(x + (width - drawWidth) / 2),
        Math.round(y + (height - drawHeight) / 2), drawWidth, drawHeight);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function renderPage(log, pageIndex) {
    const canvas = document.createElement('canvas');
    canvas.width = pageWidth;
    canvas.height = pageHeight;
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#fff';
    context.fillRect(0, 0, pageWidth, pageHeight);
    context.fillStyle = '#111';
    context.strokeStyle = '#bbb';
    context.textBaseline = 'top';
    context.font = `bold 56px ${fontFamily}`;
    context.fillText(log.header[0], 0, 0);
    context.font = `28px ${fontFamily}`;
    drawLines(context, log.header[1], 0, 68, pageWidth, 1, 34);
    context.fillText(log.header[2], 0, 104);
    context.fillRect(0, 146, pageWidth, 2);

    const top = 163;
    const gap = 18;
    const cellWidth = Math.floor((pageWidth - (log.columns - 1) * gap) / log.columns);
    const cellHeight = Math.floor((pageHeight - top - 58 - (log.rows - 1) * gap) / log.rows);
    const perPage = log.columns * log.rows;
    const photos = log.ordered.slice(pageIndex * perPage, (pageIndex + 1) * perPage);
    context.font = `24px ${fontFamily}`;
    for (const [index, photo] of photos.entries()) {
      const x = (index % log.columns) * (cellWidth + gap);
      const y = top + Math.floor(index / log.columns) * (cellHeight + gap);
      const captionTop = y + cellHeight - 153;
      context.strokeRect(x + 0.5, y + 0.5, cellWidth - 1, cellHeight - 1);
      await drawPhoto(context, photo.blob, x + 10, y + 10, cellWidth - 20, captionTop - y - 16);
      const [floor, date, file] = caption(photo);
      drawLines(context, floor, x + 10, captionTop, cellWidth - 20, 2, 28);
      context.fillText(date, x + 10, captionTop + 56);
      drawLines(context, file, x + 10, captionTop + 84, cellWidth - 20, 2, 28);
    }
    context.textAlign = 'center';
    context.fillText(`${pageIndex + 1} / ${log.pageCount}`, pageWidth / 2, pageHeight - 32);
    return canvas;
  }

  function makePdf(images) {
    const parts = [];
    const offsets = [0];
    let length = 0;
    const encoder = new TextEncoder();
    function append(data) {
      const bytes = typeof data === 'string' ? encoder.encode(data) : data;
      parts.push(bytes);
      length += bytes.byteLength ?? bytes.size;
    }
    function object(id, body, stream) {
      offsets[id] = length;
      append(`${id} 0 obj\n${body}`);
      if (stream) {
        append('\nstream\n');
        append(stream);
        append('\nendstream');
      }
      append('\nendobj\n');
    }

    // A4 in points, with the image inset 12 mm on each side.
    append('%PDF-1.4\n');
    append(Uint8Array.of(37, 226, 227, 207, 211, 10));
    object(1, '<< /Type /Catalog /Pages 2 0 R >>');
    const kids = images.map((_, index) => `${3 + index * 3} 0 R`).join(' ');
    object(2, `<< /Type /Pages /Count ${images.length} /Kids [${kids}] >>`);
    images.forEach((image, index) => {
      const id = 3 + index * 3;
      const commands = 'q\n527.24 0 0 773.86 34.02 34.02 cm\n/Im0 Do\nQ\n';
      object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /XObject << /Im0 ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R >>`);
      object(id + 1, `<< /Type /XObject /Subtype /Image /Width ${pageWidth} /Height ${pageHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.size} >>`, image);
      object(id + 2, `<< /Length ${commands.length} >>`, commands);
    });
    const xref = length;
    append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
    offsets.slice(1).forEach(offset => append(`${String(offset).padStart(10, '0')} 00000 n \n`));
    append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(parts, { type: 'application/pdf' });
  }

  async function build(photos, perPage) {
    const log = describe(photos, perPage);
    if (!log.pageCount) return log;
    const images = [];
    for (let index = 0; index < log.pageCount; index++) {
      const canvas = await renderPage(log, index);
      try {
        const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.72));
        if (!jpeg) throw new Error('写真台帳のページを画像に変換できませんでした。');
        images.push(jpeg);
      } finally {
        canvas.width = canvas.height = 0;
      }
    }
    return { blob: makePdf(images), filename: filename(photos), pageCount: log.pageCount };
  }

  return { build, describe, renderPage, filename, caption, sortPhotos };
})();
