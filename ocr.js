'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const DEFAULT_MODEL = 'gemini-2.5-flash';
  const KEY_STORE = 'inspection-ocr-keys';
  const tables = {
    sheet: { headers: ['階', '設備', '型式番号', '判定', '備考'], rows: [], raw: [] },
    plate: { headers: ['階', '写真名', '型式番号(候補)', '備考'], rows: [], raw: [] },
  };
  const engines = { local: 'ブラウザ内（Tesseract・無料）', gemini: 'Google Gemini API', vision: 'Google Cloud Vision API' };
  let savedKeys = {};
  try { savedKeys = JSON.parse(localStorage.getItem(KEY_STORE)) || {}; } catch {}
  const settings = { engine: 'local', model: DEFAULT_MODEL, keys: { ...savedKeys } };
  let mode = 'sheet';
  let selected = [];
  let rotation = 0;
  let busy = false;

  function cell(value = '', review = false) {
    return { value: String(value ?? ''), review };
  }

  function renderTable() {
    const { headers, rows, raw } = tables[mode];
    const head = $('results').tHead;
    const body = $('results').tBodies[0];
    head.replaceChildren();
    body.replaceChildren();
    const headerRow = head.insertRow();
    headers.forEach((name, index) => {
      const th = document.createElement('th');
      th.scope = 'col';
      th.append(editField(name, `列 ${index + 1} の名前`, value => { headers[index] = value; }),
        deleteButton('列削除', `列 ${index + 1} を削除`, () => {
          headers.splice(index, 1);
          rows.forEach(row => row.splice(index, 1));
          renderTable();
        }, headers.length === 1));
      headerRow.append(th);
    });
    const actionsHeading = document.createElement('th');
    actionsHeading.scope = 'col';
    actionsHeading.textContent = '操作';
    headerRow.append(actionsHeading);
    rows.forEach((row, rowIndex) => {
      const tr = body.insertRow();
      row.forEach((item, index) => {
        const td = tr.insertCell();
        td.append(editField(item.value, `${rowIndex + 1}行 ${index + 1}列`, value => { item.value = value; }));
        if (item.review) {
          td.className = 'review';
          const flag = document.createElement('span');
          flag.className = 'flag';
          flag.textContent = '要確認';
          td.append(flag);
        }
      });
      tr.insertCell().append(deleteButton('行削除', `${rowIndex + 1}行目を削除`, () => {
        rows.splice(rowIndex, 1);
        renderTable();
      }));
    });
    $('raw').textContent = raw.join('\n\n');
    $('empty').hidden = Boolean(rows.length);
  }

  function editField(value, label, onEdit) {
    const input = document.createElement('input');
    input.value = value;
    input.setAttribute('aria-label', label);
    input.addEventListener('input', () => onEdit(input.value));
    return input;
  }

  function deleteButton(text, label, action, disabled = false) {
    const button = document.createElement('button');
    button.textContent = text;
    button.setAttribute('aria-label', label);
    button.disabled = disabled;
    button.onclick = action;
    return button;
  }

  function renderSource() {
    const plate = mode === 'plate';
    $('mode-sheet').setAttribute('aria-pressed', String(!plate));
    $('mode-plate').setAttribute('aria-pressed', String(plate));
    $('source-title').textContent = plate ? '銘板の写真' : '点検表の写真';
    $('floor-field').hidden = !plate;
    $('selection').textContent = selected.length
      ? selected.map(photo => photo.name).join('、')
      : '写真が選択されていません。';
    $('preview-controls').hidden = !selected.length;
    $('recognize').disabled = busy || !selected.length;
    for (const id of ['mode-sheet', 'mode-plate', 'ocr-camera-button', 'ocr-files-button', 'ledger-open', 'rotate', 'contrast', 'open-settings', 'ocr-floor']) {
      $(id).disabled = busy;
    }
    if (!$('preview-controls').hidden) {
      drawImage(selected[0].bitmap, $('preview'), rotation, $('contrast').checked);
    }
  }

  function showEngine() {
    $('engine-status').textContent = settings.engine === 'local'
      ? engines.local : `${engines[settings.engine]} · 画像が外部（Google）に送信されます。`;
  }

  function drawImage(bitmap, canvas, degrees = 0, contrast = false) {
    const sourceWidth = bitmap.naturalWidth ?? bitmap.width;
    const sourceHeight = bitmap.naturalHeight ?? bitmap.height;
    const scale = Math.min(1, 2800 / Math.max(sourceWidth, sourceHeight));
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const sideways = degrees % 180 !== 0;
    canvas.width = sideways ? height : width;
    canvas.height = sideways ? width : height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(degrees * Math.PI / 180);
    if ('filter' in ctx && contrast) ctx.filter = 'grayscale(1) contrast(1.55)';
    ctx.drawImage(bitmap, -width / 2, -height / 2, width, height);
    if (contrast && !('filter' in ctx)) {
      const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const pixels = image.data;
      for (let i = 0; i < pixels.length; i += 4) {
        const gray = pixels[i] * 0.2126 + pixels[i + 1] * 0.7152 + pixels[i + 2] * 0.0722;
        pixels[i] = pixels[i + 1] = pixels[i + 2] = (gray - 128) * 1.55 + 128;
      }
      ctx.putImageData(image, 0, 0);
    }
    return canvas;
  }

  function clearPhotos() {
    selected.forEach(photo => photo.bitmap.close?.());
    selected = [];
    rotation = 0;
    $('contrast').checked = false;
    $('preview').width = 1;
    $('preview').height = 1;
  }

  async function decodePhoto(file) {
    if (typeof createImageBitmap === 'function') {
      try { return await createImageBitmap(file); } catch { /* Try the browser image decoder. */ }
    }
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      return image;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function selectPhotos(loadFiles) {
    clearPhotos();
    busy = true;
    $('status').textContent = '';
    $('progress').value = 0;
    renderSource();
    const failures = [];
    try {
      for (const file of await loadFiles()) {
        try {
          selected.push({ name: file.name, bitmap: await decodePhoto(file) });
        } catch {
          failures.push(file.name);
        }
      }
      if (failures.length) $('status').textContent = `開けなかった写真：${failures.join('、')}`;
    } catch {
      $('status').textContent = '写真を読み込めませんでした。';
    } finally {
      busy = false;
      renderSource();
    }
  }

  function switchMode(next) {
    if (next === mode) return;
    clearPhotos();
    mode = next;
    $('status').textContent = '';
    $('export-status').textContent = '';
    $('progress').value = 0;
    renderSource();
    renderTable();
  }

  function textRows(text, review = false) {
    return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      .map(line => line.split(/[\s|｜│]+/).filter(Boolean).map(value => cell(value, review)));
  }

  function groupWords(line) {
    const gap = Math.max(12, (line.bbox.y1 - line.bbox.y0) * 0.8);
    const groups = [];
    let previousRight;
    for (const word of line.words) {
      if (/^[|｜│]+$/.test(word.text)) {
        previousRight = undefined;
        continue;
      }
      if (previousRight === undefined || word.bbox.x0 - previousRight > gap) groups.push([]);
      groups.at(-1).push(word);
      previousRight = word.bbox.x1;
    }
    return groups;
  }

  function wordsToCell(words) {
    const value = words.map(word => word.text).join(' ').replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, '');
    return cell(value, words.some(word => word.confidence < 70));
  }

  function tesseractRows(data) {
    const lines = data.blocks?.flatMap(block => block.paragraphs.flatMap(paragraph => paragraph.lines));
    if (!lines?.length) return textRows(data.text, data.confidence < 70);
    const grouped = lines.map(groupWords);
    const defaultHeading = ['階', '設備', '型式番号', '判定', '備考'];
    const headerIndex = grouped.findIndex(groups =>
      groups.length === defaultHeading.length && groups.every((words, i) => wordsToCell(words).value === defaultHeading[i]));
    if (headerIndex < 0) return grouped.map(groups => groups.map(wordsToCell));
    const header = grouped[headerIndex];
    const boundaries = header.slice(1).map((words, index) =>
      (header[index].at(-1).bbox.x1 + words[0].bbox.x0) / 2);
    return lines.slice(headerIndex + 1).map(line => {
      const columns = header.map(() => []);
      for (const word of line.words) {
        if (/^[|｜│]+$/.test(word.text)) continue;
        const index = boundaries.findIndex(boundary => word.bbox.x0 < boundary);
        columns[index < 0 ? columns.length - 1 : index].push(word);
      }
      return columns.map(wordsToCell);
    });
  }

  function modelCandidates(text) {
    const normalized = text.normalize('NFKC').toUpperCase()
      .replace(/[‐‑‒–—−]/g, '-').replace(/[ \t]*([/-])[ \t]*/g, '$1');
    const extract = value => [...new Set((value.match(/[A-Z0-9][A-Z0-9/-]{4,}/g) || [])
      .map(candidate => candidate.replace(/[-/]+$/, '')))]
      .filter(candidate => candidate.length >= 5 && /\d/.test(candidate) && /[A-Z/-]/.test(candidate))
      .sort((a, b) => Number(b.includes('-')) - Number(a.includes('-')));
    const labeled = Array.from(normalized.matchAll(/(?:\bMODEL(?:[ \t]+NO\.?)?\b|型式(?:番号)?)[ \t:：]*([^\r\n]+)/g),
      match => match[1]).join('\n');
    const preferred = extract(labeled);
    return preferred.length ? preferred : extract(normalized);
  }

  async function recognizeExternal(engine, config, image, task, request = fetch) {
    const gemini = engine === 'gemini';
    const url = gemini
      ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`
      : 'https://vision.googleapis.com/v1/images:annotate';
    const prompt = task === 'sheet'
      ? '画像の表を1行ずつ転記し、階、設備、型式番号、判定、備考の順の文字列配列を含むJSON配列を返してください。見出しは省き、読めないセルは空文字列にしてください。'
      : '銘板に実際に印刷されている型式番号候補だけを文字列のJSON配列で返してください。';
    const payload = gemini ? {
      contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: image } }] }],
      generationConfig: { responseMimeType: 'application/json' },
    } : {
      requests: [{ image: { content: image }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }] }],
    };
    const response = await request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.keys[engine] },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`Google API エラー (HTTP ${response.status})`);
    const json = await response.json();
    if (!gemini) {
      const result = json.responses?.[0];
      if (!result || result.error) throw new Error('Cloud Vision が画像を処理できませんでした。');
      const text = result.fullTextAnnotation?.text ?? result.textAnnotations?.[0]?.description ?? '';
      return { text, rows: textRows(text) };
    }
    const text = json.candidates?.[0]?.content?.parts?.filter(part => !part.thought)
      .map(part => part.text ?? '').join('') ?? '';
    let data;
    try { data = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')); } catch {}
    if (!Array.isArray(data) || (task === 'sheet' && !data.every(Array.isArray))
        || (task === 'plate' && !data.every(value => typeof value === 'string'))) {
      throw new Error('Gemini の応答から指定形式のデータを読み取れませんでした。');
    }
    return {
      text,
      rows: task === 'sheet' ? data.map(row => row.map(value => cell(value))) : [],
      candidates: task === 'plate' ? modelCandidates(data.join('\n')) : undefined,
    };
  }

  function appendSheet(table, rows) {
    for (const row of rows) {
      const heading = row.map(item => item.value).join('').replace(/\s/g, '');
      if (heading === '階設備型式番号判定備考') continue;
      if (!row.some(item => item.value)) continue;
      const fitted = row.slice(0, table.headers.length);
      if (row.length > fitted.length) {
        const overflow = row.slice(fitted.length - 1);
        fitted[fitted.length - 1] = cell(overflow.map(item => item.value).join(' '), overflow.some(item => item.review));
      }
      while (fitted.length < table.headers.length) fitted.push(cell());
      table.rows.push(fitted);
    }
  }

  async function runOCR() {
    const engine = settings.engine;
    if (busy || !selected.length) return;
    if (engine !== 'local') {
      if (!settings.keys[engine]) {
        $('status').textContent = '設定で APIキーを入力してください。';
        return;
      }
      if (!confirm(`画像が外部（Google）に送信されます。${selected.length}枚を送信しますか？`)) return;
    }
    busy = true;
    $('progress').value = 0;
    renderSource();
    const table = tables[mode];
    const initialCount = table.rows.length;
    let index = 0;
    let worker;
    const failures = [];
    try {
      $('status').textContent = 'OCRエンジンを準備しています。';
      if (engine === 'local') {
        const asset = path => new URL(`vendor/tesseract/${path}`, location.href).href;
        worker = await new Promise((resolve, reject) => {
          Tesseract.createWorker(mode === 'sheet' ? ['jpn', 'eng'] : 'eng', 1, {
            workerPath: asset('worker.min.js'), corePath: asset('tesseract-core-lstm.wasm.js'), langPath: asset('lang'),
            gzip: true, workerBlobURL: false, cacheMethod: 'none',
            errorHandler: reject,
            logger: update => {
              if (update.status === 'recognizing text') {
                $('progress').value = (index + update.progress) / selected.length * 100;
              }
            },
          }).then(resolve, reject);
        });
        await worker.setParameters({ tessedit_pageseg_mode: mode === 'sheet' ? '6' : '11' });
      }
      const floor = $('ocr-floor').value.trim();
      for (const photo of selected) {
        $('status').textContent = `読み取り中（${index + 1}/${selected.length}）`;
        try {
          const image = index === 0 ? $('preview')
            : drawImage(photo.bitmap, document.createElement('canvas'), rotation, $('contrast').checked);
          let result;
          if (worker) {
            const { data } = await worker.recognize(image, {}, { blocks: true, text: true });
            result = { text: data.text, rows: tesseractRows(data) };
          } else {
            result = await recognizeExternal(engine, settings, image.toDataURL('image/jpeg', 0.9).split(',')[1], mode);
          }
          table.raw.push(`【${photo.name}】\n${result.text}`);
          if (mode === 'sheet') {
            appendSheet(table, result.rows);
          } else {
            const candidates = result.candidates ?? modelCandidates(result.text);
            if (!candidates.length) candidates.push('');
            for (const candidate of candidates) {
              const ambiguous = /[OI01]/.test(candidate);
              const note = candidate ? (ambiguous ? 'O/0・I/1の取り違えに注意' : '') : '型式番号を手入力してください';
              appendSheet(table, [[cell(floor), cell(photo.name), cell(candidate, true), cell(note)]]);
            }
          }
        } catch (error) {
          failures.push(`${photo.name}（${error.message}）`);
        }
        index += 1;
        $('progress').value = index / selected.length * 100;
      }
      const count = table.rows.length - initialCount;
      $('status').textContent = `${count}行を追加しました。${failures.length ? `読み取り失敗：${failures.join('、')}` : ''}`;
    } catch {
      $('status').textContent = 'OCRエンジンを起動できませんでした。配布ファイルと接続状態をご確認ください。';
    } finally {
      try { await worker?.terminate(); } catch (error) {
        console.warn('OCR worker cleanup:', error);
      } finally {
        busy = false;
        renderSource();
        renderTable();
      }
    }
  }

  function exportMatrix(table) {
    return [table.headers.slice(), ...table.rows.map(row => row.map(item => item.value))];
  }

  function makeCSV(matrix) {
    return '\uFEFF' + matrix.map(row => row.map(value =>
      /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value).join(',')).join('\r\n');
  }

  function downloadCSV() {
    const blob = new Blob([makeCSV(exportMatrix(tables[mode]))], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'inspection.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function makeTSV(matrix) {
    return matrix.map(row => row.map(value => value.replace(/[\t\r\n]/g, ' ')).join('\t')).join('\n');
  }

  function buildWorkbook(matrix) {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(matrix), '読み取り結果');
    return workbook;
  }

  async function copyTable() {
    const text = makeTSV(exportMatrix(tables[mode]));
    try {
      await navigator.clipboard.writeText(text);
      $('export-status').textContent = 'コピーしました。';
    } catch {
      $('export-status').textContent = 'コピーできませんでした。HTTPS または localhost で開くか、CSVをお使いください。';
    }
  }

  function setupSettings() {
    let draftKeys;
    let draftRemember;
    let previousEngine;
    function storeFields() {
      if (previousEngine === 'local') return;
      draftKeys[previousEngine] = $('api-key').value.trim();
      draftRemember[previousEngine] = $('remember').checked;
    }
    function showFields() {
      previousEngine = $('engine').value;
      $('api-fields').hidden = previousEngine === 'local';
      $('model-field').hidden = previousEngine !== 'gemini';
      $('api-key').value = draftKeys[previousEngine] || '';
      $('remember').checked = Boolean(draftRemember[previousEngine]);
    }
    $('open-settings').onclick = () => {
      draftKeys = { ...settings.keys };
      draftRemember = Object.fromEntries(Object.keys(savedKeys).map(engine => [engine, true]));
      $('engine').value = settings.engine;
      $('model').value = settings.model;
      showFields();
      $('settings').showModal();
    };
    $('engine').onchange = () => {
      storeFields();
      showFields();
    };
    $('cancel-settings').onclick = () => $('settings').close();
    $('settings').addEventListener('close', () => {
      $('api-key').value = '';
      draftKeys = undefined;
      draftRemember = undefined;
    });
    $('settings-form').onsubmit = event => {
      event.preventDefault();
      storeFields();
      settings.keys = draftKeys;
      settings.engine = $('engine').value;
      settings.model = $('model').value.trim() || DEFAULT_MODEL;
      const remembered = Object.fromEntries(Object.entries(draftKeys).filter(([engine, key]) => key && draftRemember[engine]));
      try {
        if (Object.keys(remembered).length) localStorage.setItem(KEY_STORE, JSON.stringify(remembered));
        else localStorage.removeItem(KEY_STORE);
        savedKeys = remembered;
        $('status').textContent = '';
      } catch {
        $('status').textContent = 'ブラウザの保存設定により、APIキーの端末保存を更新できませんでした。';
      }
      showEngine();
      $('settings').close();
    };
  }

  $('mode-sheet').onclick = () => switchMode('sheet');
  $('mode-plate').onclick = () => switchMode('plate');
  $('ocr-camera-button').onclick = () => $('ocr-camera').click();
  $('ocr-files-button').onclick = () => $('files').click();
  for (const id of ['ocr-camera', 'files']) {
    $(id).onchange = event => {
      const files = Array.from(event.target.files);
      event.target.value = '';
      if (files.length) void selectPhotos(() => files);
    };
  }
  $('rotate').onclick = () => {
    rotation = (rotation + 90) % 360;
    renderSource();
  };
  $('contrast').onchange = renderSource;
  $('recognize').onclick = runOCR;
  $('add-row').onclick = () => {
    tables[mode].rows.push(tables[mode].headers.map(() => cell()));
    renderTable();
  };
  $('add-column').onclick = () => {
    const table = tables[mode];
    table.headers.push('新しい列');
    table.rows.forEach(row => row.push(cell()));
    renderTable();
  };
  $('csv').onclick = downloadCSV;
  $('xlsx').onclick = () => XLSX.writeFile(buildWorkbook(exportMatrix(tables[mode])), 'inspection.xlsx');
  $('copy').onclick = copyTable;
  setupSettings();
  showEngine();
  renderSource();
  renderTable();

  function setupLedgerPicker() {
    const dialog = $('ledger-picker');
    const site = $('ledger-site');
    const floor = $('ledger-floor');
    const list = $('ledger-photos');
    const status = $('ledger-status');
    const chosen = new Set();
    let photos = [];
    let thumbnails = [];

    function clearThumbnails() {
      list.replaceChildren();
      thumbnails.forEach(url => URL.revokeObjectURL(url));
      thumbnails = [];
    }

    function render() {
      clearThumbnails();
      const atSite = photos.filter(photo => !site.value || photo.site === site.value);
      fillFilter(floor, atSite.map(photo => photo.floor), 'すべての階');
      const matching = atSite.filter(photo => !floor.value || photo.floor === floor.value);
      for (const photo of matching) {
        const label = document.createElement('label');
        label.className = 'ledger-choice';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = chosen.has(photo.id);
        checkbox.onchange = () => {
          if (checkbox.checked) chosen.add(photo.id);
          else chosen.delete(photo.id);
          updateStatus(matching.length);
        };
        const image = document.createElement('img');
        image.alt = '';
        image.loading = 'lazy';
        image.src = URL.createObjectURL(photo.blob);
        thumbnails.push(image.src);
        const caption = document.createElement('span');
        caption.textContent = `${photo.site} / ${photo.floor} / ${photo.filename}`;
        label.append(checkbox, image, caption);
        list.append(label);
      }
      updateStatus(matching.length);
    }

    function updateStatus(visibleCount) {
      if (!photos.length) status.textContent = '台帳に写真がありません。写真台帳タブで撮影してください。';
      else if (!chosen.size && !visibleCount) status.textContent = '条件に合う写真がありません。';
      else status.textContent = `${chosen.size}枚を選択中`;
    }

    $('ledger-open').onclick = async () => {
      const button = $('ledger-open');
      button.disabled = true;
      try {
        photos = photoLogger.photoLog.sortPhotos(await photoLogger.getPhotos());
        fillFilter(site, photos.map(photo => photo.site), 'すべての現場');
        render();
        if (!$('ocr-panel').hidden && !busy) dialog.showModal();
        else {
          clearThumbnails();
          photos = [];
        }
      } catch {
        $('status').textContent = '台帳の写真を読み込めませんでした。';
      } finally {
        button.disabled = busy;
      }
    };
    site.onchange = render;
    floor.onchange = render;
    $('ledger-close').onclick = () => dialog.close();
    dialog.addEventListener('close', () => {
      clearThumbnails();
      chosen.clear();
      photos = [];
    });
    $('ledger-use').onclick = () => {
      if (!chosen.size) {
        status.textContent = photos.length ? '写真を1枚以上選んでください。' : '台帳に写真がありません。写真台帳タブで撮影してください。';
        return;
      }
      const files = photos.filter(photo => chosen.has(photo.id))
        .map(photo => new File([photo.blob], photo.filename, { type: photo.blob.type }));
      dialog.close();
      void selectPhotos(() => files);
    };
  }

  setupLedgerPicker();
})();
