const MAX_BYTES = 40 * 1024 * 1024;
const deploymentVersion = document.documentElement.dataset.deploymentVersion;
const guided = deploymentVersion === 'v4';
const closeout = deploymentVersion === 'v3' || guided;
const recovery = !deploymentVersion && location.pathname.startsWith('/poc-010-recovery-v2/');
const CACHE = deploymentVersion ? 'findscore-pages-shell-' + deploymentVersion
  : recovery ? 'findscore-poc-010-recovery-shell-v2' : 'findscore-poc-010-shell-v1';
const databaseName = guided ? 'findscore-pages-guided-closeout'
  : closeout ? 'findscore-pages-closeout'
  : deploymentVersion ? 'findscore-pages-feasibility'
  : recovery ? 'findscore-poc-010-recovery' : 'findscore-poc-010';
const idPattern = /^[a-z0-9-]{1,64}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const catalogPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const $ = id => document.getElementById(id);
const database = new Promise((resolve, reject) => {
  const request = indexedDB.open(databaseName, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('state');
    request.result.createObjectStore('charts', {keyPath: 'id'});
    request.result.createObjectStore('assets');
    if (guided) request.result.createObjectStore('guide');
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

function commit(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error ?? new Error('Transaction aborted.'));
  });
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function sha256(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

const textDecoder = new TextDecoder('utf-8', {fatal: true});
const binaryMagic = 'FINDSCORE2\n';
const binaryHeaderSize = binaryMagic.length + 8 + 64 + 1;

async function readPackage(file) {
  requireCondition(file.size > 65, 'Invalid package size: ' + file.size.toLocaleString() + ' bytes.');
  const prefix = textDecoder.decode(await file.slice(0, binaryMagic.length).arrayBuffer());
  if (prefix === binaryMagic) {
    requireCondition(closeout, 'This package requires the closeout test build.');
    requireCondition(file.size <= 320 * 1024 * 1024, 'Package exceeds the 320 MiB test limit.');
    const header = textDecoder.decode(await file.slice(binaryMagic.length, binaryHeaderSize).arrayBuffer());
    requireCondition(/^[a-f0-9]{72}\n$/.test(header), 'Invalid binary package header.');
    const length = parseInt(header.slice(0, 8), 16);
    const start = binaryHeaderSize;
    const end = start + length;
    requireCondition(length > 0 && length <= MAX_BYTES / 10 && end <= file.size, 'Invalid manifest length.');
    const bytes = await file.slice(start, end).arrayBuffer();
    requireCondition(await sha256(bytes) === header.slice(8, 72), 'Manifest checksum mismatch.');
    return parsePackage(JSON.parse(textDecoder.decode(bytes)), file, end);
  }
  requireCondition(file.size <= MAX_BYTES, 'Invalid package size: ' + file.size.toLocaleString() + ' bytes.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  requireCondition(bytes.length === file.size, 'The selected file could not be fully read.');
  const payload = bytes.subarray(65);
  requireCondition(bytes[64] === 10 &&
    textDecoder.decode(bytes.subarray(0, 64)) === await sha256(payload), 'Package checksum mismatch.');
  return parsePackage(JSON.parse(textDecoder.decode(payload)));
}

async function parsePackage(data, binaryFile, offset = 0) {
  const {version, catalog, base, revision, charts, assets, deletions} = data;
  requireCondition(version === (binaryFile ? 2 : 1) && typeof catalog === 'string' && catalogPattern.test(catalog) &&
    Number.isSafeInteger(revision) && revision > 0 &&
    (base === null || (Number.isSafeInteger(base) && base > 0 && base < revision)) &&
    Array.isArray(charts) && Array.isArray(deletions) &&
    assets && typeof assets === 'object' && !Array.isArray(assets), 'Invalid package format.');

  const ids = new Set();
  for (const id of deletions) {
    requireCondition(base !== null && typeof id === 'string' && idPattern.test(id) &&
      !ids.has(id), 'Invalid or duplicate deletion.');
    ids.add(id);
  }
  for (const chart of charts) {
    requireCondition(chart && typeof chart.id === 'string' && idPattern.test(chart.id) &&
      !ids.has(chart.id) && typeof chart.title === 'string' && chart.title.trim() &&
      chart.title.length <= 200 && typeof chart.preview === 'string' &&
      hashPattern.test(chart.preview), 'Invalid or conflicting chart.');
    ids.add(chart.id);
  }

  const blobs = new Map();
  for (const [digest, value] of Object.entries(assets)) {
    requireCondition(hashPattern.test(digest), 'Invalid preview digest.');
    let preview;
    let bytes;
    if (binaryFile) {
      requireCondition(Number.isSafeInteger(value) && value >= 12 && value <= 64 * 1024 &&
        offset + value <= binaryFile.size, 'Invalid preview length.');
      preview = binaryFile.slice(offset, offset + value, 'image/webp');
      offset += value;
      bytes = new Uint8Array(await preview.arrayBuffer());
    } else {
      requireCondition(typeof value === 'string', 'Invalid preview encoding.');
      bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
      preview = new Blob([bytes], {type: 'image/webp'});
    }
    requireCondition(bytes.length === preview.size && bytes.length >= 12 &&
      textDecoder.decode(bytes.subarray(0, 4)) === 'RIFF' &&
      textDecoder.decode(bytes.subarray(8, 12)) === 'WEBP' &&
      await sha256(bytes) === digest, 'Preview checksum or type mismatch.');
    blobs.set(digest, preview);
  }
  requireCondition(!binaryFile || offset === binaryFile.size, 'Unexpected trailing package bytes.');
  return {catalog, base, revision, charts, deletions, blobs};
}

function applyPackage(db, data, testMode, onStaged) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['state', 'charts', 'assets'], 'readwrite');
    const state = tx.objectStore('state');
    const charts = tx.objectStore('charts');
    const assets = tx.objectStore('assets');
    let error;
    tx.oncomplete = resolve;
    tx.onabort = () => reject(error ?? tx.error ?? new Error('Import interrupted.'));

    const catalogRequest = state.get('active');
    const chartsRequest = charts.getAll();
    const assetsRequest = assets.getAllKeys();
    assetsRequest.onsuccess = () => {
      try {
        const current = catalogRequest.result;
        requireCondition(current || data.base === null, 'Install a master package first.');
        if (current) {
          requireCondition(current.catalog === data.catalog, 'Package belongs to another catalog.');
          requireCondition(data.revision > current.revision, 'Duplicate or outdated revision.');
          requireCondition(data.base === null || data.base === current.revision, 'Missing base revision.');
        }

        const full = data.base === null;
        const retained = new Map(full ? [] : chartsRequest.result.map(chart => [chart.id, chart]));
        for (const id of data.deletions) {
          requireCondition(retained.delete(id), 'Deletion references a missing chart.');
        }
        for (const chart of data.charts) retained.set(chart.id, chart);

        const existing = new Map(full ? [] : Object.entries(current?.assetSizes ?? {}));
        if (!full && !current?.assetSizes) {
          for (const key of assetsRequest.result) existing.set(key, 0);
        }
        const referenced = new Set(Array.from(retained.values(), chart => chart.preview));
        for (const digest of referenced) {
          requireCondition(existing.has(digest) || data.blobs.has(digest), 'Missing preview asset.');
        }
        for (const digest of data.blobs.keys()) {
          requireCondition(referenced.has(digest), 'Unreferenced package preview.');
        }

        if (full) {
          charts.clear();
          assets.clear();
        } else {
          for (const id of data.deletions) charts.delete(id);
          for (const digest of existing.keys()) {
            if (!referenced.has(digest)) assets.delete(digest);
          }
        }
        for (const chart of data.charts) charts.put(chart);
        for (const [digest, blob] of data.blobs) {
          if (!existing.has(digest)) assets.put(blob, digest);
        }
        const assetSizes = Object.fromEntries([...referenced].map(digest => [
          digest, existing.get(digest) || data.blobs.get(digest)?.size || 0
        ]));
        const previewBytes = Object.values(assetSizes).reduce((sum, size) => sum + size, 0);
        const finish = state.put({catalog: data.catalog, revision: data.revision, assetSizes, previewBytes}, 'active');
        if (testMode === 'abort') {
          finish.onsuccess = () => {
            error = new Error('Rollback test: update aborted before commit.');
            tx.abort();
          };
        } else if (testMode === 'hold') {
          finish.onsuccess = () => {
            if (onStaged) {
              onStaged();
            } else {
              if (recovery) $('stage').textContent = '2 of 4 · Interruption active.';
              $('status').textContent = 'Writes staged. Close the app now before the 30-second timeout.';
            }
            const deadline = performance.now() + 30000;
            // Queue a read in each callback to keep this uncommitted transaction active.
            function waitForInterruption() {
              if (performance.now() >= deadline) {
                error = new Error('Interruption test timed out. Transaction rolled back.');
                tx.abort();
              } else {
                state.get('active').onsuccess = waitForInterruption;
              }
            }
            waitForInterruption();
          };
        }
      } catch (failure) {
        error = failure;
        tx.abort();
      }
    };
  });
}


const iPad = /iPad/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const iPhone = /iPhone/.test(navigator.userAgent);
const device = iPad ? 'iPad' : iPhone ? 'iPhone' : 'Desktop verification';
const stagedKey = 'findscore-v4-guided-closeout-writes-staged';
const stages = [
  {
    id: 'master', title: 'Install the scale catalog', label: 'Select scale master package',
    file: '01-scale-master.findscore', revision: 1, count: 10001, probe: 'Study 10000',
    instruction: 'Save the six test files under On My iPhone or On My iPad. Turn on Airplane Mode and turn Wi‑Fi off, then choose the master package.',
    expected: 'Revision 1, 10,001 charts and 10,001 previews. Study 10000 opens.',
  },
  ...(iPad ? [] : [{
    id: 'interrupt', title: 'Interrupt an update', label: 'Select package to interrupt',
    file: '02-large-increment.findscore', revision: 1, count: 10001, probe: 'Study 10000',
    instruction: 'Tap Stage update. Wait for Writes staged, swipe this app away in the App Switcher within 30 seconds, then immediately reopen it from the same Home Screen icon.',
    expected: 'After reopening, revision 1 and the Study 10000 preview survive.',
  }]),
  {
    id: 'increment', title: 'Install the large update', label: 'Select large increment package',
    file: '02-large-increment.findscore', revision: 2, count: 11001, probe: 'Study 11000',
    instruction: 'Choose the large increment and let the import finish.',
    expected: 'Revision 2, 11,001 charts and previews. Study 11000 opens.',
  },
  {
    id: 'missing', title: 'Reject an update with a missing base', label: 'Select missing-base package',
    file: '03-missing-base.findscore', revision: 2, count: 11001, probe: 'Anchor Study',
    instruction: 'Choose the package that expects revision 3 while this catalog is at revision 2.',
    expected: 'Missing base revision. Revision 2 and Anchor Study stay available.',
  },
  {
    id: 'catch-up', title: 'Catch up from revision 2', label: 'Select catch-up package',
    file: '04-catch-up.findscore', revision: 4, count: 11000, probe: 'Catch-up Study',
    instruction: 'Choose the cumulative update that can advance directly to revision 4.',
    expected: 'Revision 4, 11,000 charts and previews, zero new preview assets. Catch-up Study opens and Study 00001 is removed.',
  },
  {
    id: 'replace', title: 'Replace the entire test catalog', label: 'Select replacement snapshot',
    file: '05-replacement-and-restore.findscore', revision: 5, count: 1, probe: 'Recovery Study',
    instruction: 'Choose the complete snapshot. It replaces the large disposable catalog.',
    expected: 'Revision 5, one chart and one preview. Recovery Study opens.',
  },
  {
    id: 'clear', title: 'Simulate catalog loss',
    instruction: 'Clear only this disposable v4 catalog. The accepted catalogs and the Home Screen installation are outside this reset.',
    expected: 'Revision none, zero charts and zero previews. The test report is retained.',
  },
  {
    id: 'restore', title: 'Restore from the Mac snapshot', label: 'Select the same snapshot again',
    file: '05-replacement-and-restore.findscore', revision: 5, count: 1, probe: 'Recovery Study',
    instruction: 'Stay offline and choose the same full snapshot to restore the cleared test catalog.',
    expected: 'Revision 5 is restored. Recovery Study and its stored preview open offline.',
  },
  {
    id: 'link', title: 'Open the native music app',
    label: iPad ? 'Select private forScore link file' : 'Select private iReal Pro link file',
    file: '06-private-link-targets.json',
    instruction: 'Close the target music app from the App Switcher first. Select the local link file, tap the link that appears, then return here to record the outcome.',
    expected: iPad ? 'forScore opens All I Do Is Dream Of You at absolute PDF page 21.'
      : 'iReal Pro opens the Autumn Leaves search and displays locally available matches.',
  },
];

let progress;
let selectedFile;
let previewURL;
let offlineReady = false;
let choseLink = false;
let running = false;

async function save() {
  const db = await database;
  const tx = db.transaction('guide', 'readwrite');
  const done = commit(tx);
  tx.objectStore('guide').put(progress, 'progress');
  await done;
}

async function catalogState() {
  const db = await database;
  const tx = db.transaction(['state', 'charts', 'assets']);
  const [active, charts, previews] = await Promise.all([
    result(tx.objectStore('state').get('active')),
    result(tx.objectStore('charts').getAll()),
    result(tx.objectStore('assets').count()),
  ]);
  return {active, charts, previews};
}

async function storageMetrics() {
  const api = navigator.storage;
  const [estimate, persisted] = await Promise.all([
    api?.estimate?.().catch(() => undefined),
    api?.persisted?.().catch(() => undefined),
  ]);
  return {usage: estimate?.usage ?? null, quota: estimate?.quota ?? null, persisted: persisted ?? null};
}

function showResult(kind, message) {
  $('result').dataset.kind = kind;
  $('result').textContent = message;
}

function releasePreview() {
  $('preview').hidden = true;
  $('preview').removeAttribute('src');
  if (previewURL) URL.revokeObjectURL(previewURL);
  previewURL = undefined;
}

async function verifyCatalog(stage) {
  const {active, charts, previews} = await catalogState();
  requireCondition(active?.revision === stage.revision && charts.length === stage.count &&
    previews === stage.count, 'Catalog revision or record totals differed from the expected result.');

  const startSearch = performance.now();
  const matches = charts.filter(item => item.title.toLowerCase().includes(stage.probe.toLowerCase()));
  const searchMs = performance.now() - startSearch;
  const chart = matches.find(candidate => candidate.title === stage.probe);
  requireCondition(chart, 'The expected chart was not found.');
  if (stage.id === 'catch-up') {
    requireCondition(!charts.some(item => item.id === 'study-00001'), 'Deleted chart is still present.');
  }

  const startPreview = performance.now();
  const db = await database;
  const blob = await result(db.transaction('assets').objectStore('assets').get(chart.preview));
  requireCondition(blob, 'The stored preview was not found.');
  const preview = $('preview');
  releasePreview();
  previewURL = URL.createObjectURL(blob);
  preview.src = previewURL;
  try {
    await preview.decode();
  } catch (error) {
    releasePreview();
    throw error;
  }
  const previewMs = performance.now() - startPreview;
  preview.hidden = false;
  preview.alt = chart.title + ' stored preview';
  return {
    revision: active.revision, charts: charts.length, previews, logicalBytes: active.previewBytes,
    probe: chart.title, storedBytes: blob.size, searchMs, previewMs, storage: await storageMetrics(),
  };
}

function reportText() {
  const lines = [
    'FindScore guided closeout · ' + deploymentVersion,
    'Device: ' + device,
    'Started: ' + progress.started,
    'Browser: ' + navigator.userAgent,
    'Storage baseline: ' + storageText(progress.baseline),
    'Physical device free space and peak disk use are not measured by this report.',
    '',
  ];
  for (const entry of progress.entries) {
    const stats = entry.stats;
    lines.push(entry.outcome + ' — ' + entry.title + ' · ' + entry.time, '  ' + entry.message);
    if (!stats) continue;
    if (stats.fileBytes !== undefined) lines.push('  Package bytes: ' + stats.fileBytes);
    if (stats.importMs !== undefined) lines.push('  Import: ' + formatMs(stats.importMs));
    if (stats.incomingPreviews !== undefined) lines.push('  New preview assets in package: ' + stats.incomingPreviews);
    if (stats.charts !== undefined) lines.push(
      '  Revision ' + (stats.revision ?? 'none') + ' · ' + stats.charts + ' charts · ' +
      stats.previews + ' previews · ' + stats.logicalBytes.toLocaleString() + ' logical preview bytes');
    if (stats.probe) lines.push(
      '  ' + stats.probe + ' · search ' + formatMs(stats.searchMs) + ' · preview read/decode ' +
      formatMs(stats.previewMs) + ' · ' + stats.storedBytes.toLocaleString() + ' bytes decoded');
    if (stats.storage) lines.push('  ' + storageText(stats.storage));
  }
  return lines.join('\n');
}

function formatMs(ms) {
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms.toFixed(1) + ' ms';
}

function storageText(storage) {
  return 'Origin estimate: ' + (storage.usage === null ? 'unavailable'
    : storage.usage.toLocaleString() + ' bytes used / ' + storage.quota.toLocaleString() + ' bytes quota') +
    ' · persistent mode: ' + (storage.persisted ?? 'unavailable');
}

function controls(actionLabel, action, secondaryLabel, secondary) {
  const primaryButton = $('action');
  const secondaryButton = $('secondary');
  primaryButton.hidden = !actionLabel;
  primaryButton.textContent = actionLabel ?? '';
  primaryButton.onclick = action ?? null;
  primaryButton.disabled = running;
  secondaryButton.hidden = !secondaryLabel;
  secondaryButton.textContent = secondaryLabel ?? '';
  secondaryButton.onclick = secondary ?? null;
  secondaryButton.disabled = running;
}

async function record(stage, outcome, message, stats) {
  progress.entries.push({title: stage.title, outcome, message, stats, time: new Date().toISOString()});
  if (outcome === 'PASS') progress.passed = true;
  if (stage.id === 'interrupt') {
    progress.staged = false;
    localStorage.removeItem(stagedKey);
  }
  await save();
  showResult(outcome.toLowerCase(), outcome + ' — ' + message);
}

async function next() {
  if (running) return;
  running = true;
  $('action').disabled = true;
  const previous = progress.position;
  try {
    progress.position++;
    progress.passed = false;
    await save();
    running = false;
    render();
    $('title').focus();
  } catch (error) {
    progress.position = previous;
    progress.passed = true;
    showResult('fail', 'FAIL — Could not save next stage: ' + error.message);
  } finally {
    running = false;
    $('action').disabled = false;
  }
}

function clearSelection() {
  selectedFile = undefined;
  $('test-file').value = '';
  $('selected').hidden = true;
  $('selected').textContent = '';
}

function goNext() {
  $('file-group').hidden = true;
  controls(progress.position + 1 === stages.length ? 'View test report' : 'Next step', next);
}

async function importStage(stage) {
  const file = selectedFile;
  const started = performance.now();
  const data = await readPackage(file);
  const db = await database;
  if (stage.id === 'interrupt') {
    await applyPackage(db, data, 'hold', () => {
      try {
        localStorage.setItem(stagedKey, 'yes');
        showResult('', 'Writes staged. Force-close now, then reopen from the Home Screen.');
      } catch (error) {
        showResult('fail', 'FAIL — Could not preserve the interruption marker: ' + error.message);
      }
    });
    throw new Error('The staged update committed before the app was closed.');
  }

  if (stage.id === 'missing') {
    try {
      await applyPackage(db, data);
    } catch (error) {
      requireCondition(error.message === 'Missing base revision.', error.message);
      const stats = await verifyCatalog(stage);
      await record(stage, 'PASS', 'Update rejected. Revision 2 and Anchor Study are intact.',
        {...stats, fileBytes: file.size});
      return;
    }
    throw new Error('The incompatible update was unexpectedly applied.');
  }

  if (stage.id === 'catch-up') requireCondition(data.blobs.size === 0, 'The catch-up package included preview assets.');
  await applyPackage(db, data);
  const importMs = performance.now() - started;
  const stats = await verifyCatalog(stage);
  await record(stage, 'PASS',
    'Revision ' + stats.revision + ' verified. ' + stats.probe + ' opened from local storage.',
    {...stats, importMs, fileBytes: file.size, incomingPreviews: data.blobs.size});
}

async function runStage(stage, run) {
  if (running || !offlineReady) return;
  running = true;
  $('file-group').hidden = true;
  controls();
  showResult('', 'Checking this stage…');
  try {
    await run();
  } catch (error) {
    await record(stage, 'FAIL', error.message, selectedFile ? {fileBytes: selectedFile.size} : undefined);
  } finally {
    running = false;
    clearSelection();
    if (progress.passed) goNext();
    else if (stage.file) $('file-group').hidden = false;
    else controls('Clear disposable test catalog', () => runStage(stage, () => clearCatalog(stage)));
  }
}

async function clearCatalog(stage) {
  const db = await database;
  requireCondition(db.name === 'findscore-pages-guided-closeout', 'The database is outside this test.');
  const tx = db.transaction(['state', 'charts', 'assets'], 'readwrite');
  const done = commit(tx);
  for (const name of ['state', 'charts', 'assets']) tx.objectStore(name).clear();
  await done;
  const {active, charts, previews} = await catalogState();
  requireCondition(!active && charts.length === 0 && previews === 0, 'The disposable catalog was not empty.');
  await record(stage, 'PASS', 'Disposable catalog cleared. Revision: none.', {
    charts: 0, previews: 0, logicalBytes: 0, storage: await storageMetrics(),
  });
}

async function witness(stage) {
  await runStage(stage, async () => {
    const stats = await verifyCatalog(stage);
    await record(stage, 'PASS',
      'Owner witnessed Writes staged before force-closing. Revision 1 and its preview survived.', stats);
  });
}

async function repeatInterruption(stage) {
  await record(stage, 'FAIL', 'Writes staged before force-closing was not witnessed. Repeat this stage.');
  render();
}

async function prepareLink(stage) {
  requireCondition(selectedFile.size <= 4096, 'Invalid link-test file size.');
  const target = JSON.parse(await selectedFile.text());
  const link = document.createElement('a');
  if (iPad) {
    requireCondition(typeof target.document === 'string' && /^[^\\/]{1,255}\.pdf$/i.test(target.document) &&
      Number.isSafeInteger(target.page) && target.page > 0, 'Invalid forScore test target.');
    link.href = 'forscore://open?path=' + encodeURIComponent(target.document) + '&page=' + target.page;
    link.textContent = 'Open test chart in forScore';
  } else {
    requireCondition(iPhone && typeof target.query === 'string' && target.query.trim() &&
      target.query.length <= 200, 'Invalid iReal Pro test target.');
    link.href = 'irealb://search?' + encodeURIComponent(target.query);
    link.textContent = 'Open test search in iReal Pro';
  }
  $('link').replaceChildren(link);
  $('link').hidden = false;
  $('file-group').hidden = true;
  choseLink = false;
  showResult('', 'Tap the link, then return to this app.');
  link.onclick = () => {
    choseLink = true;
    controls('I saw the expected result', async () => {
      if (!choseLink) return;
      await record(stage, 'PASS', 'Owner confirmed the expected native-app destination while offline.');
      $('link').hidden = true;
      goNext();
    }, 'The link did not pass', async () => {
      await record(stage, 'FAIL', 'Owner reported a different destination or launch failure.');
      render();
    });
  };
}

function chooseFile(stage) {
  const file = $('test-file').files[0];
  if (!file || running) return;
  $('selected').hidden = false;
  $('selected').textContent = file.name + ' · ' + file.size.toLocaleString() + ' bytes';
  if (file.name !== stage.file) {
    selectedFile = undefined;
    $('test-file').value = '';
    showResult('fail', 'FAIL — Choose the exact file shown above.');
    controls();
    return;
  }
  selectedFile = file;
  showResult('', '');
  controls(stage.id === 'interrupt' ? 'Stage update' : stage.id === 'link' ? 'Prepare App Link' : 'Import and check',
    async () => {
      if (stage.id !== 'link') return runStage(stage, () => importStage(stage));
      try {
        await prepareLink(stage);
      } catch (error) {
        await record(stage, 'FAIL', error.message);
        clearSelection();
        controls();
      }
    });
}

async function copyReport() {
  const report = $('report');
  try {
    await navigator.clipboard.writeText(report.value);
    showResult('pass', 'Copied test report.');
  } catch {
    report.focus();
    report.select();
    showResult('', 'Report selected. Use Copy to copy it.');
  }
}

function render() {
  releasePreview();
  clearSelection();
  $('link').hidden = true;
  $('link').replaceChildren();
  $('file-group').hidden = true;
  $('report-label').hidden = true;
  $('expected').hidden = $('filename').hidden = true;
  controls();
  showResult('', '');
  const stage = stages[progress.position];
  if (!stage) {
    $('count').textContent = 'All ' + stages.length + ' stages complete';
    $('title').textContent = 'Test complete';
    $('instruction').textContent = 'Copy this report to share the results.';
    $('report').value = reportText();
    $('report-label').hidden = false;
    controls('Copy test report', copyReport);
    return;
  }
  $('count').textContent = device + ' · Stage ' + (progress.position + 1) + ' of ' + stages.length;
  $('title').textContent = stage.title;
  $('instruction').textContent = stage.instruction;
  $('expected').textContent = 'Expected: ' + stage.expected;
  $('expected').hidden = false;
  if (stage.file) {
    $('filename').textContent = stage.file;
    $('filename').hidden = false;
    $('file-label').textContent = stage.label;
    $('test-file').onchange = () => chooseFile(stage);
  }
  if (progress.passed) {
    showResult('pass', 'PASS — ' + progress.entries.at(-1).message);
    goNext();
  } else if (stage.id === 'interrupt' && progress.staged) {
    $('instruction').textContent = 'Confirm you saw Writes staged and force-closed before the timeout. The app will now check the retained revision and preview.';
    controls('I saw Writes staged and force-closed', () => witness(stage),
      'Repeat the interruption', () => repeatInterruption(stage));
  } else if (stage.id === 'clear') {
    controls('Clear disposable test catalog', () => runStage(stage, () => clearCatalog(stage)));
  } else {
    $('file-group').hidden = false;
  }
}

async function checkShell() {
  const script = new URL('sw.js', location.href).href;
  const paths = ['index.html', 'manifest.json', 'import-' + deploymentVersion + '.js'];
  const controlled = navigator.serviceWorker.controller?.scriptURL === script;
  offlineReady = controlled && (await Promise.all(paths.map(path =>
    caches.match(new URL(path, location.href), {cacheName: CACHE})
  ))).every(Boolean);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  $('shell').textContent = 'Standalone: ' + standalone + ' · Offline shell ready: ' + Boolean(offlineReady);
  if (offlineReady) render();
}

(async () => {
  const db = await database;
  progress = await result(db.transaction('guide').objectStore('guide').get('progress'));
  if (!progress) {
    progress = {position: 0, started: new Date().toISOString(), baseline: await storageMetrics(), entries: []};
    await save();
  }
  if (stages[progress.position]?.id === 'interrupt' && !progress.passed) {
    progress.staged = localStorage.getItem(stagedKey) === 'yes';
  }
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    checkShell().catch(error => showResult('fail', 'FAIL — ' + error.message));
  });
  const script = new URL('sw.js', location.href).href;
  if (navigator.onLine && navigator.serviceWorker.controller?.scriptURL !== script) {
    await navigator.serviceWorker.register(script, {updateViaCache: 'none'});
  }
  await checkShell();
})().catch(error => showResult('fail', 'FAIL — ' + error.message));
