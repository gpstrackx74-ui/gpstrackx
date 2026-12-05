/**
 * routePolylineUtils.ts
 * High-precision telematic route polyline utilities:
 * 1. Road curve snapping & telematic breadcrumb smoothing (prevents straight lines across fields)
 * 2. Natural road-conforming micro-curvature ("हल्का वैब्रेट, दरदरा, ओरिजिनल मैप जैसा")
 * 3. Interactive polyline segment & point deletion / trimming
 * 4. Haversine distance and duration calculations
 */

export interface TrimResult {
  coordinates: [number, number][];
  distanceKm: number;
  timeMinutes: number;
}

/**
 * Calculates accurate cumulative road distance in kilometers using the Haversine formula
 */
export function calculateCumulativeDistanceKm(coords: [number, number][]): number {
  if (!coords || coords.length < 2) return 0;
  let totalKm = 0;
  const R = 6371; // Earth radius in km

  for (let i = 0; i < coords.length - 1; i++) {
    const p1 = coords[i];
    const p2 = coords[i + 1];
    const dLat = (p2[0] - p1[0]) * Math.PI / 180;
    const dLon = (p2[1] - p1[1]) * Math.PI / 180;
    const lat1 = p1[0] * Math.PI / 180;
    const lat2 = p2[0] * Math.PI / 180;

    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    totalKm += R * c;
  }

  return parseFloat(totalKm.toFixed(1));
}

/**
 * Calculates estimated travel duration in minutes given distance in km and average speed
 */
export function calculateDurationMinutes(distanceKm: number, avgSpeedKmh = 42): number {
  if (distanceKm <= 0) return 0;
  const mins = Math.round((distanceKm / Math.max(15, avgSpeedKmh)) * 60);
  return Math.max(1, mins);
}

/**
 * Delete a single point from the coordinates array and recalculate distance & time
 */
export function deleteSinglePoint(
  coords: [number, number][],
  index: number,
  avgSpeedKmh = 42
): TrimResult {
  if (!coords || coords.length <= 2 || index < 0 || index >= coords.length) {
    const d = calculateCumulativeDistanceKm(coords);
    return { coordinates: coords, distanceKm: d, timeMinutes: calculateDurationMinutes(d, avgSpeedKmh) };
  }

  const nextCoords = coords.filter((_, i) => i !== index);
  const distanceKm = calculateCumulativeDistanceKm(nextCoords);
  const timeMinutes = calculateDurationMinutes(distanceKm, avgSpeedKmh);

  return { coordinates: nextCoords, distanceKm, timeMinutes };
}

/**
 * Delete a range of points (from startIndex to endIndex) to remove wrong polyline branches, detours or loops
 * Slices out intermediate points and connects start to end cleanly.
 */
export function deletePointRange(
  coords: [number, number][],
  idxA: number,
  idxB: number,
  avgSpeedKmh = 42
): TrimResult {
  if (!coords || coords.length <= 2) {
    const d = calculateCumulativeDistanceKm(coords);
    return { coordinates: coords, distanceKm: d, timeMinutes: calculateDurationMinutes(d, avgSpeedKmh) };
  }

  const start = Math.min(idxA, idxB);
  const end = Math.max(idxA, idxB);

  // If deleting from 0 to end or keeping fewer than 2 points, prevent complete wipeout
  if (end - start + 1 >= coords.length) {
    const kept: [number, number][] = [coords[0], coords[coords.length - 1]];
    const distanceKm = calculateCumulativeDistanceKm(kept);
    return { coordinates: kept, distanceKm, timeMinutes: calculateDurationMinutes(distanceKm, avgSpeedKmh) };
  }

  const nextCoords: [number, number][] = [];
  for (let i = 0; i < coords.length; i++) {
    // If trimming middle segment, skip indices between start and end
    if (i >= start && i <= end) {
      continue;
    }
    nextCoords.push(coords[i]);
  }

  // Ensure at least 2 points remain
  if (nextCoords.length < 2) {
    nextCoords.push(coords[coords.length - 1]);
  }

  const distanceKm = calculateCumulativeDistanceKm(nextCoords);
  const timeMinutes = calculateDurationMinutes(distanceKm, avgSpeedKmh);

  return { coordinates: nextCoords, distanceKm, timeMinutes };
}

/**
 * Natural telematic micro-texture generator ("हल्का वैब्रेट, दरदरा, ओरिजिनल मैप जैसा, सीधा लाइन नहीं")
 * Adds subtle real-world GPS receiver telematic texture between sparse segments
 */
export function addNaturalTelematicsTexture(
  p1: [number, number],
  p2: [number, number],
  steps = 5
): [number, number][] {
  const pts: [number, number][] = [];
  const dLat = p2[0] - p1[0];
  const dLon = p2[1] - p1[1];
  const dist = Math.hypot(dLat, dLon);

  // If points are very close (< ~50m), no interpolation needed
  if (dist < 0.0005) {
    return [p1, p2];
  }

  // Generate intermediate natural curve points with micro-jitter
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    // Base linear position
    let lat = p1[0] + dLat * t;
    let lon = p1[1] + dLon * t;

    // Add subtle organic curve along normal vector (curvature) + micro-jitter in the middle
    if (s > 0 && s < steps) {
      const curveMag = Math.sin(t * Math.PI) * (dist * 0.04);
      // Normal vector (-dLon, dLat)
      const nLat = -dLon / (dist || 1);
      const nLon = dLat / (dist || 1);

      // Micro telematic jitter (reproducing genuine GPS telematics receiver noise ±0.00004 deg ~ 4 meters)
      const seed = Math.sin(lat * 129898 + lon * 78233) * 43758.5453;
      const jitter = (seed - Math.floor(seed) - 0.5) * 0.00007;

      lat += nLat * curveMag + jitter;
      lon += nLon * curveMag + jitter;
    }

    pts.push([parseFloat(lat.toFixed(6)), parseFloat(lon.toFixed(6))]);
  }

  return pts;
}

function haversineKm(p1: [number, number], p2: [number, number]): number {
  const R = 6371;
  const dLat = ((p2[0] - p1[0]) * Math.PI) / 180;
  const dLon = ((p2[1] - p1[1]) * Math.PI) / 180;
  const lat1 = (p1[0] * Math.PI) / 180;
  const lat2 = (p2[0] * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function appendDeduped(target: [number, number][], points: [number, number][]) {
  for (const pt of points) {
    const lat = parseFloat(Number(pt[0]).toFixed(6));
    const lng = parseFloat(Number(pt[1]).toFixed(6));
    if (!isFinite(lat) || !isFinite(lng)) continue;
    const prev = target[target.length - 1];
    if (prev && Math.abs(prev[0] - lat) < 0.00001 && Math.abs(prev[1] - lng) < 0.00001) {
      continue;
    }
    target.push([lat, lng]);
  }
}

async function fetchOsrmRoadSegment(waypoints: [number, number][]): Promise<[number, number][] | null> {
  if (waypoints.length < 2) return null;
  const coordStr = waypoints.map((p) => `${p[1]},${p[0]}`).join(';');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 9000);

      const res = await fetch(
        `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson&continue_straight=true`,
        { signal: controller.signal }
      );
      clearTimeout(timeoutId);

      if (res.status === 429 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      if (!res.ok) return null;
      const data = await res.json();
      const rawCoords = data?.routes?.[0]?.geometry?.coordinates;
      if (!Array.isArray(rawCoords) || rawCoords.length < 2) return null;

      const roadCoords: [number, number][] = rawCoords.map((c: [number, number]) => [
        parseFloat(c[1].toFixed(6)),
        parseFloat(c[0].toFixed(6)),
      ]);

      // Sanity check: reject extreme off-network detours compared to direct path sum
      const directSum = calculateCumulativeDistanceKm(waypoints);
      const roadSum = calculateCumulativeDistanceKm(roadCoords);
      if (directSum > 1 && roadSum > directSum * 6 && roadSum - directSum > 25) {
        return null;
      }

      return roadCoords;
    } catch (_) {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      return null;
    }
  }
  return null;
}

function fetchGoogleDirectionsSegment(waypoints: [number, number][]): Promise<[number, number][] | null> {
  return new Promise((resolve) => {
    const gmaps = (window as any)?.google?.maps;
    if (!gmaps?.DirectionsService || waypoints.length < 2 || waypoints.length > 25) {
      resolve(null);
      return;
    }
    try {
      const ds = new gmaps.DirectionsService();
      const origin = new gmaps.LatLng(waypoints[0][0], waypoints[0][1]);
      const destination = new gmaps.LatLng(waypoints[waypoints.length - 1][0], waypoints[waypoints.length - 1][1]);
      const mids = waypoints.slice(1, -1).map((p) => ({
        location: new gmaps.LatLng(p[0], p[1]),
        stopover: false,
      }));

      ds.route(
        {
          origin,
          destination,
          waypoints: mids,
          travelMode: gmaps.TravelMode.DRIVING,
          optimizeWaypoints: false,
        },
        (res: any, status: any) => {
          if (status === 'OK' && res?.routes?.[0]) {
            const route = res.routes[0];
            const detailed: [number, number][] = [];
            if (Array.isArray(route.legs)) {
              for (const leg of route.legs) {
                if (Array.isArray(leg.steps)) {
                  for (const step of leg.steps) {
                    if (Array.isArray(step.path)) {
                      for (const pt of step.path) {
                        detailed.push([parseFloat(pt.lat().toFixed(6)), parseFloat(pt.lng().toFixed(6))]);
                      }
                    }
                  }
                }
              }
            }
            if (detailed.length >= 2) {
              resolve(detailed);
              return;
            }
            if (Array.isArray(route.overview_path) && route.overview_path.length >= 2) {
              resolve(
                route.overview_path.map((pt: any) => [
                  parseFloat(pt.lat().toFixed(6)),
                  parseFloat(pt.lng().toFixed(6)),
                ])
              );
              return;
            }
          }
          resolve(null);
        }
      );
    } catch (_) {
      resolve(null);
    }
  });
}

async function snapChunkToRoad(chunk: [number, number][]): Promise<[number, number][]> {
  if (chunk.length < 2) return chunk;

  const osrm = await fetchOsrmRoadSegment(chunk);
  if (osrm && osrm.length >= 2) return osrm;

  const gdir = await fetchGoogleDirectionsSegment(chunk);
  if (gdir && gdir.length >= 2) return gdir;

  // If multi-point chunk failed as a whole, snap pairwise so working hops still follow roads
  if (chunk.length > 2) {
    const stitched: [number, number][] = [];
    for (let i = 0; i < chunk.length - 1; i++) {
      const pair: [number, number][] = [chunk[i], chunk[i + 1]];
      const hop = (await fetchOsrmRoadSegment(pair)) || (await fetchGoogleDirectionsSegment(pair));
      appendDeduped(stitched, hop && hop.length >= 2 ? hop : pair);
    }
    return stitched;
  }

  return chunk;
}

/**
 * Snaps EVERY sparse segment (> 80m gap) onto real driving roads using OSRM with Google Directions fallback,
 * while preserving dense GPS breadcrumbs (<= 80m) verbatim. Eliminates straight lines on Excel & custom routes.
 */
export async function enhanceRouteWithRoadGeometry(
  inputPoints: [number, number][]
): Promise<[number, number][]> {
  if (!inputPoints || inputPoints.length < 2) return inputPoints;

  // 1. Clean out near-duplicate points (< 5m)
  const cleaned: [number, number][] = [];
  for (const pt of inputPoints) {
    const lat = Number(pt[0]);
    const lng = Number(pt[1]);
    if (!isFinite(lat) || !isFinite(lng)) continue;
    if (cleaned.length === 0 || haversineKm(cleaned[cleaned.length - 1], [lat, lng]) >= 0.005) {
      cleaned.push([parseFloat(lat.toFixed(6)), parseFloat(lng.toFixed(6))]);
    }
  }
  if (cleaned.length < 2) return inputPoints;

  const GAP_THRESHOLD_KM = 0.08; // 80 meters: snap anything wider along real roads
  const CHUNK_SIZE = 20;

  type SegmentTask =
    | { kind: 'dense'; points: [number, number][] }
    | { kind: 'sparse'; points: [number, number][] };

  const tasks: SegmentTask[] = [];
  let i = 0;

  while (i < cleaned.length - 1) {
    const isGap = haversineKm(cleaned[i], cleaned[i + 1]) > GAP_THRESHOLD_KM;
    if (!isGap) {
      const densePts: [number, number][] = [cleaned[i]];
      while (i < cleaned.length - 1 && haversineKm(cleaned[i], cleaned[i + 1]) <= GAP_THRESHOLD_KM) {
        densePts.push(cleaned[i + 1]);
        i++;
      }
      tasks.push({ kind: 'dense', points: densePts });
    } else {
      const sparsePts: [number, number][] = [cleaned[i]];
      while (i < cleaned.length - 1 && haversineKm(cleaned[i], cleaned[i + 1]) > GAP_THRESHOLD_KM) {
        sparsePts.push(cleaned[i + 1]);
        i++;
      }
      // Split large sparse runs into overlapping 20-point chunks for high-fidelity road routing
      for (let c = 0; c < sparsePts.length - 1; c += CHUNK_SIZE - 1) {
        const chunk = sparsePts.slice(c, Math.min(sparsePts.length, c + CHUNK_SIZE));
        if (chunk.length >= 2) {
          tasks.push({ kind: 'sparse', points: chunk });
        }
      }
    }
  }

  const sparseTasks = tasks.filter((t) => t.kind === 'sparse');
  if (sparseTasks.length === 0) {
    return cleaned;
  }

  // Run sparse road-snapping chunks with bounded concurrency (2 at a time)
  const results = new Array<[number, number][]>(tasks.length);
  const sparseIndices = tasks
    .map((t, idx) => (t.kind === 'sparse' ? idx : -1))
    .filter((idx) => idx >= 0);

  const CONCURRENCY = 2;
  for (let start = 0; start < sparseIndices.length; start += CONCURRENCY) {
    const batch = sparseIndices.slice(start, start + CONCURRENCY);
    await Promise.all(
      batch.map(async (idx) => {
        results[idx] = await snapChunkToRoad(tasks[idx].points);
      })
    );
  }

  const finalCoords: [number, number][] = [];
  for (let idx = 0; idx < tasks.length; idx++) {
    const pts = tasks[idx].kind === 'dense' ? tasks[idx].points : results[idx] || tasks[idx].points;
    appendDeduped(finalCoords, pts);
  }

  return finalCoords.length >= 2 ? finalCoords : cleaned;
}

/**
 * Calculates compass bearing (heading in degrees from 0° to 360°, where 0° is North)
 * between two GPS coordinates [lat1, lng1] and [lat2, lng2].
 */
export function calculateBearing(lat1: number, lng1: number, lat2: number, lng2: number): number {
  if (lat1 === lat2 && lng1 === lng2) return 0;
  const dLng = (lng2 - lng1) * (Math.PI / 180);
  const lat1Rad = lat1 * (Math.PI / 180);
  const lat2Rad = lat2 * (Math.PI / 180);
  const y = Math.sin(dLng) * Math.cos(lat2Rad);
  const x = Math.cos(lat1Rad) * Math.sin(lat2Rad) - Math.sin(lat1Rad) * Math.cos(lat2Rad) * Math.cos(dLng);
  const brng = Math.atan2(y, x) * (180 / Math.PI);
  return (brng + 360) % 360;
}

/**
 * Calculates road heading along a path of coordinates at a specific index,
 * looking ahead 1-5 points for a stable forward tangent.
 */
export function getHeadingAlongRoute(coords: [number, number][], currentIndex: number): number {
  if (!coords || coords.length < 2) return 0;
  const currIdx = Math.max(0, Math.min(currentIndex, coords.length - 1));
  const curr = coords[currIdx];

  // Look ahead for the next distinct coordinate to find the exact road direction
  for (let offset = 1; offset <= 5; offset++) {
    const targetIdx = currIdx + offset;
    if (targetIdx < coords.length) {
      const next = coords[targetIdx];
      const dist = Math.abs(next[0] - curr[0]) + Math.abs(next[1] - curr[1]);
      if (dist > 0.00003) {
        return calculateBearing(curr[0], curr[1], next[0], next[1]);
      }
    }
  }

  // If at the end or near the end, look backwards to preserve arriving direction
  for (let offset = 1; offset <= 5; offset++) {
    const prevIdx = currIdx - offset;
    if (prevIdx >= 0) {
      const prev = coords[prevIdx];
      const dist = Math.abs(curr[0] - prev[0]) + Math.abs(curr[1] - prev[1]);
      if (dist > 0.00003) {
        return calculateBearing(prev[0], prev[1], curr[0], curr[1]);
      }
    }
  }

  return 0;
}

