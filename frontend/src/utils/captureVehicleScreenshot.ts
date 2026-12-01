import html2canvas from 'html2canvas-pro';
import { Stoppage, TollGate } from '../types';

export interface VehicleScreenshotOptions {
  containerEl: HTMLElement;
  registrationNo: string;
  routeCoords: [number, number][];
  routeColor?: string;
  startPoint?: { lat: number; lng: number; name?: string } | null;
  endPoint?: { lat: number; lng: number; name?: string } | null;
  stoppages?: Stoppage[];
  tollGates?: TollGate[];
  vehiclePosition?: { lat: number; lng: number; speed?: number; heading?: number } | null;
  center?: [number, number];
  zoom?: number;
}

export interface ScreenshotSaveResult {
  fileName: string;
  savedToFolder: boolean;
  folderName?: string;
  cancelled?: boolean;
}

// IndexedDB helper to persist chosen Desktop / screenshot directory handle across clicks & reloads
const IDB_NAME = 'gpstrackx_screenshot_store';
const IDB_STORE = 'handles';
const IDB_KEY = 'desktop_screenshot_dir';

function openHandlesDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getSavedDirHandle(): Promise<any | null> {
  try {
    const db = await openHandlesDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(IDB_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function saveDirHandle(handle: any): Promise<void> {
  try {
    const db = await openHandlesDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const req = store.put(handle, IDB_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
    });
  } catch {
    // Ignore storage failures silently
  }
}

// Web Mercator projection helpers (256px tile coordinate space)
function latLngToWorldPixel(lat: number, lng: number, zoom: number): { x: number; y: number } {
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const clampedSin = Math.max(-0.9999, Math.min(0.9999, sinLat));
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lng + 180) / 360) * scale;
  const y = (0.5 - Math.log((1 + clampedSin) / (1 - clampedSin)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function fitBoundsZoom(
  points: [number, number][],
  width: number,
  height: number,
  fallbackCenter: [number, number],
  fallbackZoom: number
): { centerLat: number; centerLng: number; zoom: number } {
  const valid = points.filter(([lat, lng]) => !isNaN(lat) && !isNaN(lng) && (Math.abs(lat) > 0.01 || Math.abs(lng) > 0.01));
  if (valid.length === 0) {
    return { centerLat: fallbackCenter[0], centerLng: fallbackCenter[1], zoom: fallbackZoom };
  }
  if (valid.length === 1) {
    return { centerLat: valid[0][0], centerLng: valid[0][1], zoom: Math.max(fallbackZoom, 12) };
  }

  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const [lat, lng] of valid) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }

  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;

  const padW = width * 0.82;
  const padH = height * 0.78;
  let bestZoom = 7;
  for (let z = 16; z >= 4; z--) {
    const nw = latLngToWorldPixel(maxLat, minLng, z);
    const se = latLngToWorldPixel(minLat, maxLng, z);
    const spanW = Math.abs(se.x - nw.x);
    const spanH = Math.abs(se.y - nw.y);
    if (spanW <= padW && spanH <= padH) {
      bestZoom = z;
      break;
    }
  }

  return { centerLat, centerLng, zoom: bestZoom };
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function drawFlagPin(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  flagColor: string,
  poleColor: string
) {
  // Shadow
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.22)';
  ctx.beginPath();
  ctx.ellipse(x, y + 2, 7, 3, 0, 0, Math.PI * 2);
  ctx.fill();

  // Pole
  ctx.strokeStyle = poleColor;
  ctx.lineWidth = 2.6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x, y - 24);
  ctx.stroke();

  // Flag banner
  ctx.fillStyle = flagColor;
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x, y - 24);
  ctx.lineTo(x + 17, y - 18.5);
  ctx.lineTo(x, y - 12);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * Renders a crisp 2x resolution Google Roadmap snapshot with the route polyline,
 * stoppages, tolls, start/destination flags, and truck marker using the same-origin tile proxy.
 */
async function renderMapSnapshotDataUrl(opts: VehicleScreenshotOptions): Promise<string> {
  const width = 1200;
  const height = 520;
  const scale = 2;

  const canvas = document.createElement('canvas');
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  ctx.scale(scale, scale);
  ctx.fillStyle = '#E5E7EB';
  ctx.fillRect(0, 0, width, height);

  const allPoints: [number, number][] = [...(opts.routeCoords || [])];
  if (opts.startPoint?.lat && opts.startPoint?.lng) allPoints.push([Number(opts.startPoint.lat), Number(opts.startPoint.lng)]);
  if (opts.endPoint?.lat && opts.endPoint?.lng) allPoints.push([Number(opts.endPoint.lat), Number(opts.endPoint.lng)]);
  if (opts.vehiclePosition?.lat && opts.vehiclePosition?.lng) allPoints.push([Number(opts.vehiclePosition.lat), Number(opts.vehiclePosition.lng)]);

  const fallbackCenter: [number, number] = opts.center || [21.8974, 82.8];
  const { centerLat, centerLng, zoom } = fitBoundsZoom(
    allPoints,
    width,
    height,
    fallbackCenter,
    opts.zoom || 8
  );

  const centerPx = latLngToWorldPixel(centerLat, centerLng, zoom);
  const topLeftX = centerPx.x - width / 2;
  const topLeftY = centerPx.y - height / 2;

  const maxTile = Math.pow(2, zoom) - 1;
  const startTileX = Math.max(0, Math.floor(topLeftX / 256));
  const endTileX = Math.min(maxTile, Math.floor((topLeftX + width) / 256));
  const startTileY = Math.max(0, Math.floor(topLeftY / 256));
  const endTileY = Math.min(maxTile, Math.floor((topLeftY + height) / 256));

  const apiRoot = import.meta.env.VITE_API_URL
    ? String(import.meta.env.VITE_API_URL).replace(/\/$/, '')
    : '';

  const tilePromises: Promise<{ img: HTMLImageElement | null; dx: number; dy: number }>[] = [];
  for (let tx = startTileX; tx <= endTileX; tx++) {
    for (let ty = startTileY; ty <= endTileY; ty++) {
      const dx = tx * 256 - topLeftX;
      const dy = ty * 256 - topLeftY;
      const url = `${apiRoot}/api/maps/tile-proxy?lyrs=m&x=${tx}&y=${ty}&z=${zoom}`;
      tilePromises.push(loadImage(url).then((img) => ({ img, dx, dy })));
    }
  }

  const tiles = await Promise.all(tilePromises);
  for (const t of tiles) {
    if (t.img) {
      ctx.drawImage(t.img, t.dx, t.dy, 256, 256);
    }
  }

  const toCanvasXY = (lat: number, lng: number) => {
    const p = latLngToWorldPixel(lat, lng, zoom);
    return { x: p.x - topLeftX, y: p.y - topLeftY };
  };

  // Draw route polyline glow & main stroke
  if (opts.routeCoords && opts.routeCoords.length >= 2) {
    const strokeColor = opts.routeColor || '#1A73E8';
    const isBlue = strokeColor.toUpperCase() === '#1A73E8' || strokeColor.toUpperCase() === '#2563EB' || strokeColor.toUpperCase() === '#3B82F6';
    const glowColor = isBlue ? 'rgba(147, 197, 253, 0.7)' : 'rgba(254, 202, 202, 0.75)';

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    ctx.beginPath();
    opts.routeCoords.forEach(([lat, lng], idx) => {
      const { x, y } = toCanvasXY(lat, lng);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = glowColor;
    ctx.lineWidth = 10;
    ctx.stroke();

    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.restore();
  }

  // Draw Toll Plazas (amber markers)
  if (opts.tollGates && opts.tollGates.length > 0) {
    for (const tg of opts.tollGates) {
      if (!tg.lat || !tg.lng) continue;
      const { x, y } = toCanvasXY(Number(tg.lat), Number(tg.lng));
      ctx.save();
      ctx.fillStyle = '#F59E0B';
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  // Draw numbered orange Stoppage points (matching live map UI)
  if (opts.stoppages && opts.stoppages.length > 0) {
    opts.stoppages.forEach((st, idx) => {
      if (!st.lat || !st.lng) return;
      const { x, y } = toCanvasXY(Number(st.lat), Number(st.lng));
      ctx.save();
      ctx.fillStyle = '#F97316';
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(idx + 1), x, y + 0.5);
      ctx.restore();
    });
  }

  // Draw Start Green Flag & Destination Red Flag
  if (opts.startPoint?.lat && opts.startPoint?.lng) {
    const p = toCanvasXY(Number(opts.startPoint.lat), Number(opts.startPoint.lng));
    drawFlagPin(ctx, p.x, p.y, '#10B981', '#065F46');
  }
  if (opts.endPoint?.lat && opts.endPoint?.lng) {
    const p = toCanvasXY(Number(opts.endPoint.lat), Number(opts.endPoint.lng));
    drawFlagPin(ctx, p.x, p.y, '#E60012', '#7F1D1D');
  }

  // Draw 3D Truck icon at vehicle position
  if (opts.vehiclePosition?.lat && opts.vehiclePosition?.lng) {
    const { x, y } = toCanvasXY(Number(opts.vehiclePosition.lat), Number(opts.vehiclePosition.lng));
    const truckImg = await loadImage('/images/truck-3d.png');
    if (truckImg) {
      ctx.save();
      ctx.translate(x, y);
      const heading = opts.vehiclePosition.heading ?? 140;
      const rotRad = (((heading - 140) % 360) * Math.PI) / 180;
      ctx.rotate(rotRad);
      ctx.drawImage(truckImg, -18, -18, 36, 36);
      ctx.restore();
    } else {
      ctx.save();
      ctx.fillStyle = '#0F172A';
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(x, y, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  // Top-right Roadmap / Zoom UI pill for authentic screenshot look
  ctx.save();
  ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 1;
  const rx = width - 160;
  const ry = 14;
  ctx.beginPath();
  ctx.roundRect(rx, ry, 144, 32, 10);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 12px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('+   −   |   Roadmap', rx + 72, ry + 16);
  ctx.restore();

  return canvas.toDataURL('image/png');
}

function normalizePngFileName(rawName: string, fallbackName: string): string {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
  if (!cleaned) return fallbackName;
  return /\.png$/i.test(cleaned) ? cleaned : `${cleaned}.png`;
}

function buildDefaultScreenshotFileName(registrationNo: string): string {
  const cleanReg = String(registrationNo || 'VEHICLE').replace(/[^A-Za-z0-9_-]/g, '');
  const now = new Date();
  const stamp = [
    String(now.getDate()).padStart(2, '0'),
    String(now.getMonth() + 1).padStart(2, '0'),
    now.getFullYear(),
    '_',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0')
  ].join('');
  return `${cleanReg}_${stamp}.png`;
}

interface PreparedSaveTarget {
  fileHandle?: any;
  dirHandle?: any;
  fileName: string;
  folderName?: string;
  cancelled?: boolean;
}

/**
 * Opens folder selection ONLY once (on first ever capture) to remember Desktop/screenshot,
 * then opens the Save File dialog every time directly inside that saved folder so the user
 * can type any screenshot filename and save directly to it.
 */
async function prepareScreenshotSaveTarget(defaultFileName: string): Promise<PreparedSaveTarget> {
  const win = window as any;
  let dirHandle = await getSavedDirHandle();

  // First time only: pick Desktop / parent folder and save its "screenshot" handle in IndexedDB
  if (!dirHandle && typeof win.showDirectoryPicker === 'function') {
    try {
      const pickedHandle = await win.showDirectoryPicker({
        id: 'gpstrackx-screenshot-dir',
        mode: 'readwrite',
        startIn: 'desktop'
      });

      dirHandle =
        pickedHandle.name.toLowerCase() === 'screenshot'
          ? pickedHandle
          : await pickedHandle.getDirectoryHandle('screenshot', { create: true });

      await saveDirHandle(dirHandle);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return { fileName: defaultFileName, cancelled: true };
      }
    }
  }

  // Always open Save File dialog pre-targeted at the remembered folder so user can enter file name
  if (typeof win.showSaveFilePicker === 'function') {
    const pickerTypes = [
      {
        description: 'PNG Image',
        accept: { 'image/png': ['.png'] }
      }
    ];
    try {
      const fileHandle = await win.showSaveFilePicker({
        id: 'gpstrackx-screenshot-file',
        startIn: dirHandle || 'desktop',
        suggestedName: defaultFileName,
        types: pickerTypes
      });
      return {
        fileHandle,
        dirHandle,
        fileName: fileHandle.name || defaultFileName,
        folderName: dirHandle?.name || 'screenshot'
      };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return { fileName: defaultFileName, cancelled: true };
      }
      // If startIn handle was deleted/unavailable, retry with desktop startIn
      if (dirHandle && err?.name !== 'NotAllowedError' && err?.name !== 'SecurityError') {
        try {
          const fileHandle = await win.showSaveFilePicker({
            id: 'gpstrackx-screenshot-file',
            startIn: 'desktop',
            suggestedName: defaultFileName,
            types: pickerTypes
          });
          return {
            fileHandle,
            fileName: fileHandle.name || defaultFileName,
            folderName: 'screenshot'
          };
        } catch (retryErr: any) {
          if (retryErr?.name === 'AbortError') {
            return { fileName: defaultFileName, cancelled: true };
          }
        }
      }
    }
  }

  // Fallback (e.g. right after first-time directory picker consumes activation, or non-Chromium browsers)
  const entered = window.prompt('Enter screenshot file name:', defaultFileName);
  if (entered === null) {
    return { fileName: defaultFileName, cancelled: true };
  }
  const chosenFileName = normalizePngFileName(entered, defaultFileName);

  if (dirHandle) {
    try {
      const perm = await dirHandle.queryPermission({ mode: 'readwrite' });
      const granted = perm === 'granted' || (await dirHandle.requestPermission({ mode: 'readwrite' })) === 'granted';
      if (granted) {
        return {
          dirHandle,
          fileName: chosenFileName,
          folderName: dirHandle.name || 'screenshot'
        };
      }
    } catch {
      // Fall back to standard browser download below
    }
  }

  return { fileName: chosenFileName };
}

async function writeBlobToTarget(blob: Blob, target: PreparedSaveTarget): Promise<ScreenshotSaveResult> {
  if (target.fileHandle) {
    const writable = await target.fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return {
      fileName: target.fileHandle.name || target.fileName,
      savedToFolder: true,
      folderName: target.folderName || 'screenshot'
    };
  }

  if (target.dirHandle) {
    const fileHandle = await target.dirHandle.getFileHandle(target.fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return {
      fileName: target.fileName,
      savedToFolder: true,
      folderName: target.folderName || target.dirHandle.name || 'screenshot'
    };
  }

  // Standard browser download fallback
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = target.fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);

  return {
    fileName: target.fileName,
    savedToFolder: false
  };
}

/**
 * Captures the full Vehicle Tracking telemetry + filter + playback + map view at full 1260px
 * desktop resolution (100% original readable font sizes, never shrunk/zoomed out) and saves
 * using the remembered Desktop/screenshot folder with a user-entered filename.
 */
export async function captureAndSaveVehicleScreenshot(
  opts: VehicleScreenshotOptions
): Promise<ScreenshotSaveResult> {
  const defaultFileName = buildDefaultScreenshotFileName(opts.registrationNo);
  const saveTarget = await prepareScreenshotSaveTarget(defaultFileName);
  if (saveTarget.cancelled) {
    return {
      fileName: defaultFileName,
      savedToFolder: false,
      cancelled: true
    };
  }

  const mapSnapshotUrl = await renderMapSnapshotDataUrl(opts);

  const canvas = await html2canvas(opts.containerEl, {
    scale: 2,
    useCORS: true,
    allowTaint: false,
    backgroundColor: '#FFFFFF',
    logging: false,
    windowWidth: 1320,
    onclone: (_clonedDoc, clonedEl) => {
      // Force crisp full-size desktop layout so text stays original readable size (not zoomed-out)
      clonedEl.style.width = '1260px';
      clonedEl.style.minWidth = '1260px';
      clonedEl.style.maxWidth = '1260px';
      clonedEl.style.margin = '0';
      clonedEl.style.boxSizing = 'border-box';

      // Hide admin-only toolbar buttons like the Screenshot button itself
      clonedEl.querySelectorAll('[data-screenshot-hide="true"]').forEach((node) => {
        (node as HTMLElement).style.display = 'none';
      });

      // Swap live Google/Leaflet map DOM with our crisp high-res same-origin PNG map snapshot
      const mapWrapper = clonedEl.querySelector('[data-screenshot-map="true"]') as HTMLElement | null;
      if (mapWrapper && mapSnapshotUrl) {
        mapWrapper.innerHTML = '';
        const img = _clonedDoc.createElement('img');
        img.src = mapSnapshotUrl;
        img.alt = 'Route Map';
        img.style.width = '100%';
        img.style.height = '520px';
        img.style.objectFit = 'cover';
        img.style.borderRadius = '16px';
        img.style.border = '1px solid #E2E8F0';
        img.style.display = 'block';
        mapWrapper.appendChild(img);
      }
    }
  });

  const blob: Blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Failed to generate screenshot image.'));
    }, 'image/png');
  });

  return await writeBlobToTarget(blob, saveTarget);
}
