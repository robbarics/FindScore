const MAX_BYTES = 40 * 1024 * 1024;
const deploymentVersion = document.documentElement.dataset.deploymentVersion;
const recovery = !deploymentVersion && location.pathname.startsWith('/poc-010-recovery-v2/');
const CACHE = deploymentVersion ? 'findscore-pages-shell-' + deploymentVersion
  : recovery ? 'findscore-poc-010-recovery-shell-v2' : 'findscore-poc-010-shell-v1';
const databaseName = deploymentVersion ? 'findscore-pages-feasibility'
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

async function readPackage(file) {
  requireCondition(file.size > 65 && file.size <= MAX_BYTES,
    'Invalid package size: ' + file.size.toLocaleString() + ' bytes. Select the local AirDrop file again.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  requireCondition(bytes.length === file.size, 'The selected file could not be fully read.');
  const decoder = new TextDecoder('utf-8', {fatal: true});
  const payload = bytes.subarray(65);
  requireCondition(bytes[64] === 10 &&
    decoder.decode(bytes.subarray(0, 64)) === await sha256(payload), 'Package checksum mismatch.');

  const {version, catalog, base, revision, charts, assets, deletions} = JSON.parse(decoder.decode(payload));
  requireCondition(version === 1 && typeof catalog === 'string' && catalogPattern.test(catalog) &&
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
    requireCondition(hashPattern.test(digest) && typeof value === 'string', 'Invalid preview encoding.');
    const binary = Uint8Array.from(atob(value), char => char.charCodeAt(0));
    requireCondition(binary.length >= 12 && decoder.decode(binary.subarray(0, 4)) === 'RIFF' &&
      decoder.decode(binary.subarray(8, 12)) === 'WEBP' && await sha256(binary) === digest,
    'Preview checksum or type mismatch.');
    blobs.set(digest, new Blob([binary], {type: 'image/webp'}));
  }
  return {catalog, base, revision, charts, deletions, blobs};
}

function applyPackage(db, data, testMode) {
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

        const existing = new Set(full ? [] : assetsRequest.result);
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
          for (const digest of existing) {
            if (!referenced.has(digest)) assets.delete(digest);
          }
        }
        for (const chart of data.charts) charts.put(chart);
        for (const [digest, blob] of data.blobs) {
          if (!existing.has(digest)) assets.put(blob, digest);
        }
        const finish = state.put({catalog: data.catalog, revision: data.revision}, 'active');
        if (testMode === 'abort') {
          finish.onsuccess = () => {
            error = new Error('Rollback test: update aborted before commit.');
            tx.abort();
          };
        } else if (testMode === 'hold') {
          finish.onsuccess = () => {
            $('stage').textContent = '2 of 4 · Interruption active.';
            $('status').textContent = 'Writes staged. Close the app now before the 30-second timeout.';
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

let chartList = [];
let busy = false;
let previewURL;
let previewRequest = 0;
let revision;
let recoveryProgress;

function clearPreview() {
  ++previewRequest;
  if (previewURL) URL.revokeObjectURL(previewURL);
  previewURL = undefined;
  $('preview').replaceChildren();
  $('preview-status').textContent = '';
}

function renderStage() {
  if (!recovery) return;
  if (revision === undefined) {
    $('stage').textContent = '1 of 4 · Install the master package.';
    $('apply').textContent = 'Install master';
  } else if (revision === 1 && recoveryProgress !== 'staged') {
    $('stage').textContent = '2 of 4 · Master installed. Import the increment and close the app when prompted.';
    $('apply').textContent = 'Stage update';
  } else if (revision === 1) {
    $('stage').textContent = '3 of 4 · Revision 1 retained. Check Beta Study, then retry the increment.';
    $('apply').textContent = 'Retry update';
  } else if (recoveryProgress === 'duplicate-passed') {
    $('stage').textContent = 'Complete · Revision 2 retained after duplicate rejection.';
    $('apply').textContent = 'Check duplicate';
  } else {
    $('stage').textContent = '4 of 4 · Update installed. Select the same increment to check duplicate rejection.';
    $('apply').textContent = 'Check duplicate';
  }
}

async function saveRecoveryProgress(value) {
  requireCondition(recovery, 'Recovery Test only.');
  const db = await database;
  const tx = db.transaction('state', 'readwrite');
  const done = commit(tx);
  const state = tx.objectStore('state');
  if (value) state.put(value, 'recovery-progress');
  else state.delete('recovery-progress');
  await done;
  recoveryProgress = value;
}

async function resetRecovery() {
  requireCondition(recovery, 'Recovery Test only.');
  const db = await database;
  requireCondition(db.name === 'findscore-poc-010-recovery', 'Unexpected recovery database.');
  const tx = db.transaction(['state', 'charts', 'assets'], 'readwrite');
  const done = commit(tx);
  for (const name of ['state', 'charts', 'assets']) tx.objectStore(name).clear();
  await done;
  $('package').value = '';
  $('apply').disabled = true;
  $('abort').checked = false;
  $('search').value = '';
  $('selection').textContent = '';
  $('status').textContent = '';
  clearPreview();
  await refresh();
}

function renderSearch() {
  const query = $('search').value.trim().toLowerCase();
  const matches = chartList.filter(chart => chart.title.toLowerCase().includes(query));
  $('results').replaceChildren(...matches.slice(0, 20).map(chart => {
    const button = document.createElement('button');
    button.textContent = chart.title;
    button.onclick = () => showPreview(chart).catch(error => {
      $('preview-status').textContent = error.message;
    });
    return button;
  }));
}

async function showPreview(chart) {
  const token = ++previewRequest;
  const db = await database;
  const blob = await result(db.transaction('assets').objectStore('assets').get(chart.preview));
  requireCondition(blob, 'Stored preview is missing.');
  const image = new Image();
  const url = URL.createObjectURL(blob);
  try {
    image.src = url;
    image.alt = chart.title + ' preview';
    await image.decode();
    if (token !== previewRequest) return;
    if (previewURL) URL.revokeObjectURL(previewURL);
    previewURL = url;
    $('preview').replaceChildren(image);
    $('preview-status').textContent = chart.title + ' — ' + blob.size.toLocaleString() + ' stored bytes.';
  } finally {
    if (previewURL !== url) URL.revokeObjectURL(url);
  }
}

async function refresh() {
  const db = await database;
  const tx = db.transaction(['state', 'charts', 'assets']);
  const [active, charts, count, progress] = await Promise.all([
    result(tx.objectStore('state').get('active')),
    result(tx.objectStore('charts').getAll()),
    result(tx.objectStore('assets').count()),
    recovery ? result(tx.objectStore('state').get('recovery-progress')) : undefined,
  ]);
  revision = active?.revision;
  recoveryProgress = progress;
  chartList = charts;
  $('summary').textContent = 'Revision: ' + (active?.revision ?? 'none') +
    ' · Charts: ' + charts.length + ' · Unique previews: ' + count;
  renderSearch();
  renderStage();
}

async function checkShell() {
  const script = new URL('./sw.js', location.href).href;
  const controlled = navigator.serviceWorker?.controller?.scriptURL === script;
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const scriptName = deploymentVersion ? 'import-' + deploymentVersion + '.js' : 'import.js';
  const paths = ['index.html', 'manifest.json', scriptName];
  const cached = controlled && (await Promise.all(paths.map(path =>
    caches.match(new URL(path, location.href), {cacheName: CACHE})
  ))).every(Boolean);
  $('shell').textContent = 'Standalone: ' + standalone + ' · Offline shell ready: ' + Boolean(cached);
}

function configureDeploymentUpdate() {
  const controls = $('deployment');
  controls.hidden = false;
  $('build').textContent = 'App version: ' + deploymentVersion;
  $('check-update').onclick = async () => {
    $('update-status').textContent = 'Checking for an app update…';
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      requireCondition(registration, 'Open the test online once to install the offline shell.');
      await registration.update();
      $('update-status').textContent = 'Check complete. Reopen or reload to use the available version.';
    } catch (error) {
      $('update-status').textContent = 'Update check failed: ' + error.message;
    }
  };
  $('reload-build').onclick = () => {
    if (busy) {
      $('update-status').textContent = 'Wait for the catalog import to finish.';
      return;
    }
    location.reload();
  };
}

$('search').oninput = renderSearch;
$('package').onchange = () => {
  const file = $('package').files[0];
  $('selection').textContent = file ? file.name + ' · ' + file.size.toLocaleString() + ' bytes' : '';
  $('apply').disabled = busy || !file;
};
if (recovery) {
  $('reset').hidden = $('stage').hidden = false;
  $('abort-option').hidden = true;
  document.title = 'FindScore Recovery Test';
  document.querySelector('h1').textContent = 'FindScore Recovery Test';
}
$('reset').onclick = async () => {
  if (busy || !recovery) return;
  busy = true;
  $('reset').disabled = $('package').disabled = $('apply').disabled = true;
  try {
    await resetRecovery();
  } catch (error) {
    $('status').textContent = error.message;
  } finally {
    busy = false;
    $('reset').disabled = $('package').disabled = false;
    $('apply').disabled = !$('package').files.length;
  }
};
$('apply').onclick = async () => {
  const file = $('package').files[0];
  if (busy || !file) return;
  busy = true;
  $('apply').disabled = $('package').disabled = $('reset').disabled = true;
  const testMode = recovery
    ? (revision === 1 && recoveryProgress !== 'staged' ? 'hold' : '')
    : ($('abort').checked ? 'abort' : '');
  $('status').textContent = 'Verifying ' + file.name + '…';
  let data;
  let marked = false;
  try {
    data = await readPackage(file);
    if (recovery) {
      const master = revision === undefined;
      requireCondition(master ? data.base === null && data.revision === 1
        : data.base === 1 && data.revision === 2, master
        ? 'Choose 01-master.findscore.txt.' : 'Choose 02-increment.findscore.txt.');
      if (testMode === 'hold') {
        await saveRecoveryProgress('staged');
        marked = true;
      }
    }
    await applyPackage(await database, data, testMode);
    clearPreview();
    $('status').textContent = 'Imported revision ' + data.revision +
      ' · Preview assets in package: ' + data.blobs.size;
    await refresh();
  } catch (error) {
    $('status').textContent = error.message;
    try {
      if (marked) await saveRecoveryProgress(undefined);
      if (recovery && revision === 2 && data?.revision === 2 &&
          error.message === 'Duplicate or outdated revision.') {
        await saveRecoveryProgress('duplicate-passed');
      }
      renderStage();
    } catch (progressError) {
      $('status').textContent = progressError.message;
    }
  } finally {
    $('package').value = '';
    $('package').disabled = false;
    $('reset').disabled = !recovery;
    busy = false;
  }
};

(async () => {
  await refresh();
  $('reset').disabled = !recovery;
  if (deploymentVersion) configureDeploymentUpdate();
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    checkShell().catch(error => { $('shell').textContent = error.message; });
  });
  const script = new URL('./sw.js', location.href).href;
  if (navigator.serviceWorker.controller?.scriptURL !== script && navigator.onLine) {
    const options = deploymentVersion ? {updateViaCache: 'none'} : undefined;
    await navigator.serviceWorker.register(script, options);
  }
  await checkShell();
})().catch(error => { $('status').textContent = error.message; });
