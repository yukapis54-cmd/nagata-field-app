'use strict';

const $ = id => document.getElementById(id);
const tags = [...$('tags').querySelectorAll('button')];
const floorButtons = [...$('floor-grid').querySelectorAll('button')];
const galleryUrls = [];
const state = { photos: [], lastId: null, detailId: null, pending: null };
let database;
let lastUrl;
let detailUrl;
let recent = [];
let persistenceRequested = false;

function openDatabase() {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('floor-photo-logger', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('photos', { keyPath: 'id', autoIncrement: true });
      db.createObjectStore('sequences');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transact(stores, mode, run) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, mode);
    transaction.onabort = () => reject(transaction.error);
    const readResult = run(transaction);
    transaction.oncomplete = () => resolve(readResult?.());
  });
}

const pad = (number, width = 2) => String(number).padStart(width, '0');
const sequenceLabel = number => pad(number, 3);
const day = date => `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
const time = date => `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
const safeName = value => value.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_');
const localTimestamp = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

async function savePhoto(blob, { site, floor, tag = '', memo = '', takenAt = new Date() }) {
  site = site.trim();
  floor = floor.trim();
  if (!site || !floor) throw new Error('現場名と階・階段番号を入力してください。');
  const photo = { site, floor, tag, memo, takenAt: takenAt.toISOString(), timestamp: localTimestamp(takenAt), blob };
  const saved = await transact(['photos', 'sequences'], 'readwrite', transaction => {
    const sequences = transaction.objectStore('sequences');
    const key = [site, floor];
    const request = sequences.get(key);
    request.onsuccess = () => {
      photo.sequence = (request.result ?? 0) + 1;
      photo.filename = `${safeName(site)}_${safeName(floor)}_${day(takenAt)}-${time(takenAt)}_${sequenceLabel(photo.sequence)}.jpg`;
      sequences.put(photo.sequence, key);
      const add = transaction.objectStore('photos').add(photo);
      add.onsuccess = () => { photo.id = add.result; };
    };
    return () => photo;
  });
  void updatePersistence(true);
  return saved;
}

async function updatePersistence(request = false) {
  try {
    let persistent;
    if (request && !persistenceRequested) {
      persistenceRequested = true;
      persistent = await navigator.storage?.persist?.();
      localStorage.setItem('floor-photo-persistence-requested', '1');
    } else if (!request) {
      persistenceRequested = localStorage.getItem('floor-photo-persistence-requested') === '1';
      persistent = await navigator.storage?.persisted?.();
    }
    if (persistent !== undefined) {
      $('storage-status').textContent = `保存領域：${persistent ? '永続' : '通常'}`;
    }
  } catch { /* Storage persistence is optional. */ }
}

function getPhotos() {
  return transact(['photos'], 'readonly', transaction => {
    const request = transaction.objectStore('photos').getAll();
    return () => request.result.reverse();
  });
}

function deletePhoto(id) {
  return transact(['photos'], 'readwrite', transaction => {
    transaction.objectStore('photos').delete(id);
  });
}

function updateMemo(id, memo) {
  return transact(['photos'], 'readwrite', transaction => {
    const photos = transaction.objectStore('photos');
    const request = photos.get(id);
    request.onsuccess = () => {
      if (request.result) photos.put({ ...request.result, memo });
    };
  });
}

async function convertToJpeg(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('画像の変換に失敗しました。')), 'image/jpeg', 0.85);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function csvCell(value) {
  const text = String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

async function buildZip(photos) {
  const zip = new JSZip();
  const folder = zip.folder('photos');
  const used = new Set();
  const rows = ['file,現場,階,種別,メモ,撮影日時,連番'];
  for (const photo of photos) {
    let name = photo.filename;
    let suffix = 2;
    while (used.has(name.toLowerCase())) {
      name = photo.filename.replace(/\.jpg$/, `_${suffix++}.jpg`);
    }
    used.add(name.toLowerCase());
    folder.file(name, photo.blob);
    rows.push([`photos/${name}`, photo.site, photo.floor, photo.tag, photo.memo,
      photo.timestamp, sequenceLabel(photo.sequence)].map(csvCell).join(','));
  }
  zip.file('index.csv', '\uFEFF' + rows.join('\r\n') + '\r\n');
  return zip.generateAsync({ type: 'blob' });
}

function showError(target, error, message) {
  $(target).textContent = error?.name === 'QuotaExceededError'
    ? '端末の保存容量が不足しています。写真をZIPでバックアップし、空き容量を増やしてください。'
    : message;
}

function updateRecent(site) {
  if (site) {
    recent = [site, ...recent.filter(item => item !== site)].slice(0, 12);
    try { localStorage.setItem('floor-photo-recent-sites', JSON.stringify(recent)); } catch { /* Storage may be unavailable. */ }
  }
  const options = [...new Set([...recent, ...state.photos.map(photo => photo.site)])];
  $('sites').replaceChildren(...options.map(value => new Option(value, value)));
}

function syncFloorButtons() {
  const value = $('floor').value.trim();
  const selected = floorButtons.find(button => button.dataset.floor === value && value)
    ?? (value ? floorButtons.at(-1) : null);
  for (const button of floorButtons) {
    button.setAttribute('aria-pressed', String(button === selected));
  }
}

function stepFloor(direction) {
  const input = $('floor');
  const value = input.value.trim().replace(/[０-９ＢｂＦｆ－]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
  const basement = /^B(\d+)(F|階)?$/i.exec(value);
  const regular = /^(-?\d+)(F|階)?$/i.exec(value);
  const stairs = /^(.*\D-)(\d+)$/.exec(value);
  if (!value) input.value = direction > 0 ? '1F' : 'B1';
  else if (basement || regular) {
    const current = basement ? -Number(basement[1]) : Number(regular[1]);
    const next = current + direction || direction;
    const suffix = basement?.[2] ?? regular?.[2] ?? '';
    input.value = next < 0 ? `B${-next}${suffix === '階' ? suffix : ''}` : `${next}${suffix || (basement ? 'F' : '')}`;
  } else if (stairs) input.value = stairs[1] + pad(Math.max(1, Number(stairs[2]) + direction), stairs[2].length);
  else {
    $('capture-status').textContent = 'この階名は増減できません。階・階段番号を入力してください。';
    input.focus();
    return;
  }
  syncFloorButtons();
  $('capture-status').textContent = '';
}

function fillFilter(select, values, title) {
  const current = select.value;
  const unique = [...new Set(values)].sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }));
  select.replaceChildren(new Option(title, ''), ...unique.map(value => new Option(value, value)));
  if (unique.includes(current)) select.value = current;
}

function filteredPhotos() {
  const site = $('site-filter').value;
  const floor = $('floor-filter').value;
  return state.photos.filter(photo => (!site || photo.site === site) && (!floor || photo.floor === floor));
}

function renderGallery() {
  const site = $('site-filter').value;
  fillFilter($('floor-filter'), state.photos.filter(photo => !site || photo.site === site).map(photo => photo.floor), 'すべての階');
  const photos = filteredPhotos();
  const bytes = state.photos.reduce((sum, photo) => sum + photo.blob.size, 0);
  $('stats').textContent = `表示 ${photos.length}件 / 全${state.photos.length}件 · 写真の容量 約${(bytes / 1048576).toLocaleString('ja-JP', { maximumFractionDigits: 2, minimumFractionDigits: 2 })} MB`;
  for (const id of ['export-filter', 'share-filter']) $(id).disabled = !photos.length;
  for (const id of ['export-all', 'share-all']) $(id).disabled = !state.photos.length;
  galleryUrls.splice(0).forEach(url => URL.revokeObjectURL(url));
  const gallery = $('gallery');
  gallery.replaceChildren();
  if (!photos.length) {
    gallery.textContent = state.photos.length ? '条件に合う写真がありません。' : '保存された写真はまだありません。';
    return;
  }
  const groups = new Map();
  for (const photo of photos) {
    const key = JSON.stringify([photo.site, photo.floor]);
    if (!groups.has(key)) {
      const section = document.createElement('section');
      section.className = 'group';
      const heading = document.createElement('h3');
      const grid = document.createElement('div');
      grid.className = 'photos';
      section.append(heading, grid);
      gallery.append(section);
      groups.set(key, { heading, grid });
    }
    const button = document.createElement('button');
    button.className = 'photo';
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    const url = URL.createObjectURL(photo.blob);
    galleryUrls.push(url);
    img.src = url;
    const caption = document.createElement('span');
    caption.textContent = [sequenceLabel(photo.sequence), photo.tag].filter(Boolean).join(' · ');
    button.setAttribute('aria-label', `${photo.floor} 写真 ${caption.textContent}`);
    button.append(img, caption);
    button.addEventListener('click', () => openDetail(photo));
    const { heading, grid } = groups.get(key);
    grid.append(button);
    heading.textContent = `${photo.site} / ${photo.floor}（${grid.childElementCount}枚）`;
  }
}

function renderLast() {
  if (lastUrl) URL.revokeObjectURL(lastUrl);
  const photo = state.photos.find(item => item.id === state.lastId);
  $('last').hidden = !photo;
  if (!photo) {
    $('last-image').removeAttribute('src');
    lastUrl = undefined;
    return;
  }
  lastUrl = URL.createObjectURL(photo.blob);
  $('last-image').src = lastUrl;
  $('last-caption').textContent = `${photo.site} / ${photo.floor} · ${sequenceLabel(photo.sequence)}`;
}

async function refreshPhotos() {
  state.photos = await getPhotos();
  fillFilter($('site-filter'), state.photos.map(photo => photo.site), 'すべての現場');
  renderGallery();
  renderLast();
  updateRecent();
}

function openDetail(photo) {
  state.detailId = photo.id;
  detailUrl = URL.createObjectURL(photo.blob);
  $('detail-image').src = detailUrl;
  $('detail-caption').textContent = [photo.filename, photo.tag, photo.timestamp].filter(Boolean).join(' · ');
  $('edit-memo').value = photo.memo;
  $('detail-status').textContent = '';
  $('detail').showModal();
}

$('detail').addEventListener('close', () => {
  URL.revokeObjectURL(detailUrl);
  $('detail-image').removeAttribute('src');
});
$('close-detail').onclick = () => $('detail').close();

async function changeDetail(button, operation, message) {
  const controls = ['save-memo', 'delete-photo', 'close-detail'];
  controls.forEach(id => { $(id).disabled = true; });
  $('detail-status').textContent = '';
  try {
    await operation();
    $('detail').close();
    await refreshPhotos();
    $('library-status').textContent = message;
  } catch (error) {
    showError($('detail').open ? 'detail-status' : 'library-status', error, '写真一覧を更新できませんでした。');
  } finally {
    controls.forEach(id => { $(id).disabled = false; });
    if ($('detail').open) $(button).focus();
  }
}

$('save-memo').onclick = () => changeDetail('save-memo',
  () => updateMemo(state.detailId, $('edit-memo').value), 'メモを保存しました。');
$('delete-photo').onclick = () => {
  if (confirm('この写真を削除しますか？')) {
    const id = state.detailId;
    changeDetail('delete-photo', () => deletePhoto(id), '写真を削除しました。');
  }
};

for (const button of floorButtons) {
  button.onclick = () => {
    $('floor').value = button.dataset.floor;
    syncFloorButtons();
    $('capture-status').textContent = '';
    if (!button.dataset.floor) {
      button.setAttribute('aria-pressed', 'true');
      $('floor').focus();
    }
  };
}
$('floor').addEventListener('input', syncFloorButtons);

$('plus').onclick = () => stepFloor(1);
$('minus').onclick = () => stepFloor(-1);
$('site').addEventListener('change', () => updateRecent($('site').value.trim()));
tags.forEach(button => button.onclick = () => {
  const selected = button.getAttribute('aria-pressed') === 'true';
  tags.forEach(tag => tag.setAttribute('aria-pressed', String(tag === button && !selected)));
});
$('shoot').onclick = () => {
  const site = $('site').value.trim();
  const floor = $('floor').value.trim();
  if (!site || !floor) {
    $('capture-status').textContent = site ? '階を選ぶか、階・階段番号を入力してください。' : '現場名を入力してください。';
    $(site ? 'floor' : 'site').focus();
    return;
  }
  if (!('capture' in $('camera'))) {
    $('capture-status').textContent = 'このブラウザではカメラを直接起動できません。画像ファイルを選択してください。';
  } else {
    $('capture-status').textContent = '';
  }
  updateRecent(site);
  state.pending = { site, floor, tag: tags.find(tag => tag.getAttribute('aria-pressed') === 'true')?.textContent ?? '', memo: $('memo').value };
  $('camera').click();
};
$('camera').addEventListener('change', async () => {
  const files = [...$('camera').files];
  const pending = state.pending;
  state.pending = null;
  $('camera').value = '';
  if (!files.length || !pending) return;
  $('shoot').disabled = true;
  $('capture-status').textContent = '写真を保存中…';
  const saved = [];
  const failures = [];
  const takenAt = new Date();
  try {
    for (const file of files) {
      try {
        const blob = await convertToJpeg(file);
        saved.push(await savePhoto(blob, { ...pending, takenAt }));
      } catch (error) {
        failures.push(error);
      }
    }
    if (!saved.length) {
      showError('capture-status', failures.find(error => error?.name === 'QuotaExceededError') ?? failures[0],
        '写真を保存できませんでした。対応する画像で再度お試しください。');
      return;
    }
    const photo = saved.at(-1);
    state.lastId = photo.id;
    const message = `${photo.floor} の写真 ${sequenceLabel(photo.sequence)} を保存しました`;
    const failureMessage = failures.length ? ` ${failures.length}枚を保存できませんでした。` : '';
    try {
      await refreshPhotos();
      $('capture-status').textContent = `${message}（累計${state.photos.length}枚）${failureMessage}`;
    } catch {
      $('capture-status').textContent = `${message}。写真一覧を更新できませんでした。${failureMessage}`;
    }
    if ($('auto-share').checked) void sharePhotos(saved).catch(() => {});
  } finally {
    $('shoot').disabled = false;
  }
});

$('undo').onclick = async () => {
  const id = state.lastId;
  if (id === null) return;
  $('undo').disabled = true;
  try {
    await deletePhoto(id);
    if (state.lastId === id) state.lastId = null;
    await refreshPhotos();
    $('capture-status').textContent = '直前の写真を取り消しました。';
  } catch (error) {
    showError('capture-status', error, '写真の取り消しに失敗しました。');
  } finally {
    $('undo').disabled = false;
  }
};

for (const id of ['site-filter', 'floor-filter']) $(id).onchange = renderGallery;

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function sharePhotos(photos) {
  return shareFiles(photos.map(photo => new File([photo.blob], photo.filename, { type: 'image/jpeg' })));
}

async function shareFiles(files) {
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false;
  const data = { files };
  try {
    if (!navigator.canShare(data)) return false;
    await navigator.share(data);
    return true;
  } catch (error) {
    return error?.name === 'AbortError';
  }
}

async function shareOne(id) {
  const photo = state.photos.find(item => item.id === id);
  if (photo && !await sharePhotos([photo])) download(photo.blob, photo.filename);
}

async function downloadZip(photos, all) {
  if (!photos.length) return;
  const site = new Set(photos.map(photo => photo.site)).size === 1 ? photos[0].site : '全件';
  $('library-status').textContent = 'ZIPを作成中…';
  try {
    const blob = await buildZip(photos);
    download(blob, `${safeName(all ? '全件' : site)}_${day(new Date())}.zip`);
    $('library-status').textContent = `${photos.length}件のZIPをダウンロードしました。`;
  } catch (error) {
    showError('library-status', error, 'ZIPを作成できませんでした。絞り込みで件数を減らしてお試しください。');
  }
}

async function shareBatch(all) {
  const photos = all ? state.photos : filteredPhotos();
  if (photos.length && !await sharePhotos(photos)) await downloadZip(photos, all);
}

$('share-detail').onclick = () => shareOne(state.detailId);
$('share-last').onclick = () => shareOne(state.lastId);
$('share-filter').onclick = () => shareBatch(false);
$('share-all').onclick = () => shareBatch(true);
$('export-filter').onclick = () => downloadZip(filteredPhotos(), false);
$('export-all').onclick = () => downloadZip(state.photos, true);
$('auto-share').onchange = () => {
  try { localStorage.setItem('floor-photo-auto-share', String($('auto-share').checked)); } catch { /* Optional setting. */ }
};

const printView = $('photolog-print-view');
const pdfShareButton = $('photolog-share');
let pendingPdf;

function clearPrintView() {
  document.body.classList.remove('printing-photolog');
  printView.replaceChildren();
  $('photolog-print').disabled = false;
}

window.addEventListener('afterprint', () => {
  if (document.body.classList.contains('printing-photolog')) clearPrintView();
});

async function outputPhotoLog(print) {
  const photos = filteredPhotos();
  const perPage = Number($('photolog-size').value);
  const log = photoLog.describe(photos, perPage);
  const status = $('library-status');
  pendingPdf = undefined;
  pdfShareButton.hidden = true;
  if (!log.pageCount) {
    status.textContent = log.message;
    return;
  }

  const button = $(print ? 'photolog-print' : 'photolog-pdf');
  button.disabled = true;
  status.textContent = '写真台帳を作成中…';
  try {
    if (print) {
      for (let index = 0; index < log.pageCount; index++) {
        printView.append(await photoLog.renderPage(log, index));
      }
      document.body.classList.add('printing-photolog');
      status.textContent = `印刷用の写真台帳を用意しました（${log.pageCount}ページ）。`;
      window.print();
      return;
    }

    const pdf = await photoLog.build(photos, perPage);
    const file = new File([pdf.blob], pdf.filename, { type: pdf.blob.type });
    if (navigator.share && navigator.canShare?.({ files: [file] }) && navigator.userActivation?.isActive === false) {
      pendingPdf = file;
      pdfShareButton.hidden = false;
      status.textContent = `PDFを作成しました（${pdf.pageCount}ページ）。「PDFを共有/保存」を押してください。`;
    } else if (await shareFiles([file])) {
      status.textContent = `PDFを作成しました（${pdf.pageCount}ページ）。`;
    } else {
      download(file, file.name);
      status.textContent = `PDFをダウンロードしました（${pdf.pageCount}ページ）。`;
    }
  } catch (error) {
    if (print) clearPrintView();
    showError('library-status', error, '写真台帳を作成できませんでした。絞り込みで件数を減らしてお試しください。');
  } finally {
    if (!print) button.disabled = false;
  }
}

$('photolog-size').onchange = () => {
  try { localStorage.setItem('floor-photo-photolog-size', $('photolog-size').value); } catch { /* Optional setting. */ }
};
$('photolog-pdf').onclick = () => outputPhotoLog(false);
$('photolog-print').onclick = () => outputPhotoLog(true);
pdfShareButton.onclick = async () => {
  const file = pendingPdf;
  if (!file) return;
  pendingPdf = undefined;
  pdfShareButton.hidden = true;
  const shared = await shareFiles([file]);
  if (!shared) download(file, file.name);
  $('library-status').textContent = shared ? 'PDFを作成しました。' : 'PDFをダウンロードしました。';
};

async function initialize() {
  $('shoot').disabled = true;
  try {
    recent = JSON.parse(localStorage.getItem('floor-photo-recent-sites') || '[]');
    $('site').value = recent[0] ?? '';
    $('auto-share').checked = localStorage.getItem('floor-photo-auto-share') === 'true';
    const perPage = localStorage.getItem('floor-photo-photolog-size');
    if (['2', '4', '6'].includes(perPage)) $('photolog-size').value = perPage;
  } catch { recent = []; }
  void updatePersistence();
  try {
    await refreshPhotos();
    $('shoot').disabled = false;
  } catch (error) {
    showError('capture-status', error, '端末内の保存領域を開けません。ブラウザの設定をご確認ください。');
    renderGallery();
  }
}

window.photoLogger = { photoLog, savePhoto, getPhotos, refreshPhotos, buildZip, convertToJpeg, ready: initialize() };
const appTabs = [
  { button: $('tab-photo'), panel: $('photo-panel') },
  { button: $('tab-ocr'), panel: $('ocr-panel') }
];

function selectTab(active) {
  for (const tab of appTabs) {
    tab.button.setAttribute('aria-pressed', String(tab === active));
    tab.panel.hidden = tab !== active;
  }
  $('photo-footer').hidden = active !== appTabs[0];
  try { sessionStorage.setItem('field-app-tab', active.button.id); } catch {}
}

for (const tab of appTabs) {
  tab.button.onclick = () => {
    if (tab.panel.hidden) {
      selectTab(tab);
      window.scrollTo(0, 0);
    }
  };
}
try {
  const savedTab = sessionStorage.getItem('field-app-tab');
  selectTab(appTabs.find(tab => tab.button.id === savedTab) ?? appTabs[0]);
} catch { selectTab(appTabs[0]); }

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {
    $('offline-status').textContent = 'オフラインの準備に失敗しました。接続後にページを開き直してください。';
  });
}
