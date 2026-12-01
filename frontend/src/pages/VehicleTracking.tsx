import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { api } from '../api/client';
import { Vehicle, RouteDetail, Stoppage, TollGate } from '../types';
import { InteractiveMap } from '../components/InteractiveMap';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { DMYDateInput, formatToDMY, normalizeToYMD } from '../components/DMYDateInput';
import { SearchableSelect } from '../components/SearchableSelect';
import { getHeadingAlongRoute } from '../utils/routePolylineUtils';
import { captureAndSaveVehicleScreenshot } from '../utils/captureVehicleScreenshot';
import {
  Navigation,
  Plus,
  ArrowLeft,
  Truck,
  MapPin,
  Flag,
  Calendar,
  Clock,
  Gauge,
  Phone,
  Mail,
  Hash,
  Radio,
  ShieldCheck,
  FileText,
  Download,
  AlertCircle,
  RefreshCw,
  Play,
  Pause,
  RotateCcw,
  FastForward,
  Camera,
  CheckCircle2
} from 'lucide-react';

// Helper to format any time string ("HH:mm", "H:mm", "HH:mm:ss", "12hr") to clean "hh:mm AM/PM"
function formatTimeTo12Hour(timeStr: string | undefined | null): string {
  if (!timeStr) return '';
  const s = String(timeStr).trim();
  const match = s.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/i);
  if (!match) return s;
  let h = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const ampm = match[3] ? match[3].toUpperCase() : (h >= 12 ? 'PM' : 'AM');
  if (!match[3]) {
    h = h % 12 === 0 ? 12 : h % 12;
  }
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
}

// Convert any time string (HH:mm, hh:mm AM/PM) to total minutes from midnight (0..1439)
function timeToMinutes(timeStr: string | undefined | null): number | null {
  if (!timeStr) return null;
  const s = String(timeStr).trim();
  const match = s.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/i);
  if (!match) return null;
  let h = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const ampm = match[3] ? match[3].toLowerCase() : null;
  if (ampm === 'pm' && h < 12) h += 12;
  if (ampm === 'am' && h === 12) h = 0;
  return h * 60 + m;
}

interface VehicleTrackingProps {
  vehicleId: number;
  historicalTrip?: any | null;
  viewSource?: 'assigned-vehicle' | 'trip-history';
  onBack: () => void;
  onPlanRoute?: (vehicleId: number) => void;
  onSwitchVehicle?: (vehicleId: number) => void;
}

export const VehicleTracking: React.FC<VehicleTrackingProps> = ({
  vehicleId,
  historicalTrip,
  viewSource,
  onBack,
  onPlanRoute,
  onSwitchVehicle
}) => {
  const { isAdmin } = useAuth();
  const [vehicle, setVehicle] = useState<Vehicle | null>(null);
  const [vehicleList, setVehicleList] = useState<Vehicle[]>([]);
  const [activeRoute, setActiveRoute] = useState<RouteDetail | null>(null);
  const [stoppages, setStoppages] = useState<Stoppage[]>([]);
  const [manualTolls, setManualTolls] = useState<TollGate[]>([]);
  const [loading, setLoading] = useState(true);
  const [allTrips, setAllTrips] = useState<any[]>([]);
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [isUserManualDateFilter, setIsUserManualDateFilter] = useState<boolean>(false);

  // Filter Period
  const [period, setPeriod] = useState<'today' | '7days' | '30days'>('today');
  const [fromDate, setFromDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [fromTime, setFromTime] = useState('12:00 AM');
  const [toDate, setToDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [toTime, setToTime] = useState('11:59 PM');

  // Vehicle Route Playback Simulation State (Unconditional top-level hooks)
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackIndex, setPlaybackIndex] = useState<number>(0);
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(1);

  // Admin-only full-size Screenshot Capture state
  const screenshotRef = React.useRef<HTMLDivElement>(null);
  const [isCapturingScreenshot, setIsCapturingScreenshot] = useState(false);
  const [screenshotToast, setScreenshotToast] = useState<{ text: string; isError?: boolean } | null>(null);

  const todayYMD = React.useMemo(() => new Date().toISOString().split('T')[0], []);

  // Effective date selected or currently inspected
  const effectiveDate = React.useMemo(() => {
    return normalizeToYMD(selectedDate || fromDate || (activeRoute?.trip_date ? activeRoute.trip_date : todayYMD));
  }, [selectedDate, fromDate, activeRoute?.trip_date, todayYMD]);

  // Is previous date (strictly earlier than today)
  const isPreviousDate = React.useMemo(() => {
    return Boolean(effectiveDate && effectiveDate < todayYMD);
  }, [effectiveDate, todayYMD]);

  // Is current date (today)
  const isToday = React.useMemo(() => {
    return Boolean(!effectiveDate || effectiveDate >= todayYMD);
  }, [effectiveDate, todayYMD]);

  // Trips specifically falling on the currently inspected date, sorted by start/loading time
  const tripsOnSelectedDate = React.useMemo(() => {
    const targetYMD = normalizeToYMD(selectedDate || fromDate || activeRoute?.trip_date || todayYMD);
    if (!targetYMD) return [];
    return allTrips.filter((t: any) => {
      const d1 = normalizeToYMD(t.trip_date || (t.created_at ? t.created_at.split('T')[0] : ''));
      const d2 = normalizeToYMD(t.end_trip_date || t.trip_date || d1);
      return d1 === targetYMD || (d1 <= targetYMD && d2 >= targetYMD);
    }).sort((a: any, b: any) => {
      const m1 = timeToMinutes(a.start_trip_time) ?? 0;
      const m2 = timeToMinutes(b.start_trip_time) ?? 0;
      return m1 - m2;
    });
  }, [allTrips, selectedDate, fromDate, activeRoute?.trip_date, todayYMD]);

  // Operational status resolution
  const vehicleStatusRaw = String(vehicle?.status || '').toLowerCase().trim();
  const routeStatusRaw = String(activeRoute?.operational_status || '').toLowerCase().trim();

  // Explicit stop status check
  const isVehicleExplicitlyStopped = Boolean(
    vehicleStatusRaw === 'stop' ||
    vehicleStatusRaw === 'stopped' ||
    vehicleStatusRaw === 'inactive' ||
    vehicleStatusRaw === 'parking' ||
    (routeStatusRaw === 'stop' && vehicleStatusRaw !== 'moving') ||
    (routeStatusRaw === 'stopped' && vehicleStatusRaw !== 'moving') ||
    (routeStatusRaw === 'completed' && vehicleStatusRaw !== 'moving')
  );

  // Explicit moving status check
  const isVehicleExplicitlyMoving = !isVehicleExplicitlyStopped && Boolean(
    vehicleStatusRaw === 'moving' ||
    routeStatusRaw === 'moving'
  );

  // Overall isMoving flag
  const isMoving = Boolean(activeRoute && isVehicleExplicitlyMoving);
  const isStopped = !isMoving;
  const isParking = vehicleStatusRaw === 'parking';
  const isLiveMovingMode = isMoving;

  // RULE (from user request):
  // When vehicle status is MOVING:
  // 1. DO NOT show route line on map (hideRouteLine = true)
  // 2. DO NOT show route play simulation controls (showRoutePlayBar = false)
  // 3. DO show vehicle moving smoothly along the allotted route coordinates
  // When vehicle status is STOP (or inactive):
  // 1. DO show route line on map (hideRouteLine = false)
  // 2. DO show route play simulation controls (showRoutePlayBar = true)
  const hideRouteLine = isMoving;

  const [liveSpeed, setLiveSpeed] = useState<number>(48);

  useEffect(() => {
    if (!isLiveMovingMode) {
      setLiveSpeed(0);
      return;
    }
    const timer = setInterval(() => {
      const jitter = Math.floor(Math.sin(Date.now() / 2000) * 4) + (Math.floor(Math.random() * 3) - 1);
      setLiveSpeed(Math.max(40, Math.min(58, 48 + jitter)));
    }, 2000);
    return () => clearInterval(timer);
  }, [isLiveMovingMode]);

  // Load available vehicles for instant in-map vehicle switching
  useEffect(() => {
    api.getVehicles()
      .then(vehs => {
        const list = vehs || [];
        setVehicleList(list);
        if ((!vehicleId || vehicleId <= 0) && list.length > 0) {
          fetchVehicleDetails(list[0].id, true);
        }
      })
      .catch(() => { });
  }, [vehicleId]);

  const fetchVehicleDetails = async (targetId: number, isInitial = false) => {
    if (!targetId || targetId <= 0) {
      setVehicle(null);
      setActiveRoute(null);
      setStoppages([]);
      setManualTolls([]);
      setAllTrips([]);
      setLoading(false);
      return;
    }
    try {
      if (isInitial) setLoading(true);
      const [data, trips] = await Promise.all([
        api.getVehicle(targetId),
        api.getVehicleTrips(targetId).catch(() => [])
      ]);
      setVehicle(data.vehicle);
      const fetchedTrips = trips || [];
      const combinedTrips = [...fetchedTrips];
      if (data.activeRoute && !combinedTrips.some(t => String(t.id) === String(data.activeRoute.id))) {
        combinedTrips.unshift(data.activeRoute);
      }
      const seenTripIds = new Set<string>();
      const uniqueTrips = combinedTrips.filter(t => {
        if (!t || !t.id) return false;
        const key = String(t.id);
        if (seenTripIds.has(key)) return false;
        seenTripIds.add(key);
        return true;
      });
      setAllTrips(uniqueTrips);
      const tripsList = uniqueTrips;

      // If a specific historical trip was passed from Trip History, display it with full route details
      if (historicalTrip) {
        selectTrip(historicalTrip);
      } else if (isInitial || !selectedDate || !isUserManualDateFilter) {
        if (data.activeRoute) {
          selectTrip(data.activeRoute);
        } else if (tripsList.length > 0) {
          selectTrip(tripsList[0]);
        } else {
          setActiveRoute(null);
          setStoppages([]);
          setManualTolls([]);
        }
      } else {
        // User has a selected date, find trip matching selectedDate and time
        const targetYMD = normalizeToYMD(selectedDate);
        const tripsOnDate = tripsList.filter((t: any) => {
          const d1 = normalizeToYMD(t.trip_date || (t.created_at ? t.created_at.split('T')[0] : ''));
          const d2 = normalizeToYMD(t.end_trip_date || t.trip_date || d1);
          return d1 === targetYMD || (d1 <= targetYMD && d2 >= targetYMD);
        });

        if (tripsOnDate.length > 0) {
          const inputMins = timeToMinutes(fromTime);
          let chosen = null;
          if (inputMins !== null) {
            chosen = tripsOnDate.find((t: any) => {
              const sM = timeToMinutes(t.start_trip_time);
              const eM = timeToMinutes(t.end_trip_time);
              if (sM !== null && Math.abs(sM - inputMins) <= 30) return true;
              if (sM !== null && eM !== null && inputMins >= sM && inputMins <= eM) return true;
              return false;
            });
          }
          if (!chosen) {
            chosen = tripsOnDate.find((t: any) => t.is_active) || tripsOnDate[0];
          }
          selectTrip(chosen);
        } else if (data.activeRoute && !isUserManualDateFilter) {
          selectTrip(data.activeRoute);
        } else if (tripsList.length > 0 && !isUserManualDateFilter) {
          selectTrip(tripsList[0]);
        } else {
          setActiveRoute(null);
          setStoppages([]);
          setManualTolls([]);
        }
      }
    } catch (err) {
      console.error('Failed to load vehicle telemetry:', err);
      setVehicle(null);
      setActiveRoute(null);
      setStoppages([]);
      setManualTolls([]);
      setAllTrips([]);
    } finally {
      if (isInitial) setLoading(false);
    }
  };

  const selectTrip = (trip: any) => {
    setActiveRoute(trip);
    const rDate = normalizeToYMD(trip.trip_date || (trip.created_at ? trip.created_at.split('T')[0] : ''));
    const eDate = normalizeToYMD(trip.end_trip_date || trip.trip_date || rDate);
    if (rDate) {
      setSelectedDate(rDate);
      setFromDate(rDate);
      setToDate(eDate || rDate);
    }
    if (trip.start_trip_time) {
      setFromTime(formatTimeTo12Hour(trip.start_trip_time));
    }
    if (trip.end_trip_time) {
      setToTime(formatTimeTo12Hour(trip.end_trip_time));
    }

    try {
      if (Array.isArray(trip.waypoints) && trip.waypoints.length > 0) {
        setStoppages(trip.waypoints);
      } else if (trip.waypoints_json) {
        const wp = typeof trip.waypoints_json === 'string' ? JSON.parse(trip.waypoints_json) : trip.waypoints_json;
        if (Array.isArray(wp)) setStoppages(wp);
      } else {
        setStoppages([]);
      }
    } catch (_) {
      setStoppages([]);
    }

    try {
      if (Array.isArray(trip.toll_gates) && trip.toll_gates.length > 0) {
        setManualTolls(trip.toll_gates);
      } else if (trip.toll_gates_json) {
        const tg = typeof trip.toll_gates_json === 'string' ? JSON.parse(trip.toll_gates_json) : trip.toll_gates_json;
        if (Array.isArray(tg)) setManualTolls(tg);
      } else {
        setManualTolls([]);
      }
    } catch (_) {
      setManualTolls([]);
    }
  };

  const handleDateChange = (newDate: string, tripsList = allTrips) => {
    setIsUserManualDateFilter(true);
    const ymd = normalizeToYMD(newDate);
    setSelectedDate(ymd);
    setFromDate(ymd);
    setToDate(ymd);

    if (!ymd) return;

    const tripsOnDate = tripsList.filter((t: any) => {
      const d1 = normalizeToYMD(t.trip_date || (t.created_at ? t.created_at.split('T')[0] : ''));
      const d2 = normalizeToYMD(t.end_trip_date || t.trip_date || d1);
      return d1 === ymd || (d1 <= ymd && d2 >= ymd);
    });

    if (tripsOnDate.length > 0) {
      const inputMins = timeToMinutes(fromTime);
      let chosen = null;
      if (inputMins !== null) {
        chosen = tripsOnDate.find((t: any) => {
          const sM = timeToMinutes(t.start_trip_time);
          const eM = timeToMinutes(t.end_trip_time);
          if (sM !== null && Math.abs(sM - inputMins) <= 30) return true;
          if (sM !== null && eM !== null && inputMins >= sM && inputMins <= eM) return true;
          return false;
        });
      }
      if (!chosen) {
        chosen = tripsOnDate.find((t: any) => t.is_active) || tripsOnDate[0];
      }
      selectTrip(chosen);
    } else {
      setActiveRoute(null);
      setStoppages([]);
      setManualTolls([]);
    }
  };

  const handleTimeChange = (newVal: string, isFrom = true) => {
    if (isFrom) {
      setFromTime(newVal);
    } else {
      setToTime(newVal);
    }
    setIsUserManualDateFilter(true);

    const targetYMD = normalizeToYMD(selectedDate || fromDate || activeRoute?.trip_date || todayYMD);
    if (!targetYMD) return;

    const tripsOnDate = allTrips.filter((t: any) => {
      const d1 = normalizeToYMD(t.trip_date || (t.created_at ? t.created_at.split('T')[0] : ''));
      const d2 = normalizeToYMD(t.end_trip_date || t.trip_date || d1);
      return d1 === targetYMD || (d1 <= targetYMD && d2 >= targetYMD);
    });

    if (tripsOnDate.length === 0) {
      setActiveRoute(null);
      setStoppages([]);
      setManualTolls([]);
      return;
    }

    const inputMins = timeToMinutes(newVal);
    if (inputMins === null) return;

    // Find trip matching this time on this date
    let matchingTrip = tripsOnDate.find((t: any) => {
      const sM = timeToMinutes(t.start_trip_time);
      const eM = timeToMinutes(t.end_trip_time);
      if (sM !== null && Math.abs(sM - inputMins) <= 30) return true;
      if (sM !== null && eM !== null && inputMins >= sM && inputMins <= eM) return true;
      return false;
    });

    // Closest start time fallback within 60 minutes
    if (!matchingTrip) {
      let minDiff = 61;
      tripsOnDate.forEach((t: any) => {
        const sM = timeToMinutes(t.start_trip_time);
        if (sM !== null) {
          const diff = Math.abs(sM - inputMins);
          if (diff < minDiff) {
            minDiff = diff;
            matchingTrip = t;
          }
        }
      });
    }

    if (matchingTrip) {
      selectTrip(matchingTrip);
      if (isFrom) {
        setFromTime(newVal);
      } else {
        setToTime(newVal);
      }
    } else {
      // User entered a time with no trip on this date
      setActiveRoute(null);
      setStoppages([]);
      setManualTolls([]);
    }
  };

  useEffect(() => {
    if (!vehicleId) return;
    fetchVehicleDetails(vehicleId, true);
    const interval = setInterval(() => {
      // Background network fetch preserves user selected date
      if (!isPlaying) {
        fetchVehicleDetails(vehicleId, false);
      }
    }, 10000);
    return () => clearInterval(interval);
  }, [vehicleId, isPlaying, selectedDate]);

  // Parse route coordinates safely with useMemo
  const parsedCoordinates = React.useMemo<[number, number][]>(() => {
    if (!activeRoute) return [];
    let coords: [number, number][] = [];
    if (activeRoute.overview_polyline) {
      try {
        const parsed = typeof activeRoute.overview_polyline === 'string'
          ? JSON.parse(activeRoute.overview_polyline)
          : activeRoute.overview_polyline;
        if (Array.isArray(parsed)) {
          coords = parsed
            .map((p: any): [number, number] => Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p.lat), Number(p.lng)])
            .filter((c: [number, number]): boolean => !isNaN(c[0]) && !isNaN(c[1]));
        }
      } catch (e) {
        coords = [];
      }
    }
    // Fallback if coordinates array is empty but route has start and end points
    if (coords.length < 2 && activeRoute.start_lat && activeRoute.end_lat) {
      coords = [
        [Number(activeRoute.start_lat), Number(activeRoute.start_lng)],
        [Number(activeRoute.end_lat), Number(activeRoute.end_lng)]
      ];
    }
    return coords;
  }, [activeRoute?.id, activeRoute?.overview_polyline, activeRoute?.start_lat, activeRoute?.start_lng, activeRoute?.end_lat, activeRoute?.end_lng]);

  // Smooth sub-step interpolated path for buttery-smooth vehicle motion without vibration/jitter
  const smoothPlaybackCoordinates = React.useMemo<[number, number][]>(() => {
    if (parsedCoordinates.length <= 1) return parsedCoordinates;

    // If already dense, use directly
    if (parsedCoordinates.length >= 300) return parsedCoordinates;

    // Sub-steps between waypoints
    const subSteps = parsedCoordinates.length > 100 ? 3 : parsedCoordinates.length > 30 ? 6 : 10;
    const interpolated: [number, number][] = [];

    for (let i = 0; i < parsedCoordinates.length - 1; i++) {
      const p1 = parsedCoordinates[i];
      const p2 = parsedCoordinates[i + 1];
      for (let s = 0; s < subSteps; s++) {
        const ratio = s / subSteps;
        const lat = p1[0] + (p2[0] - p1[0]) * ratio;
        const lng = p1[1] + (p2[1] - p1[1]) * ratio;
        interpolated.push([Number(lat.toFixed(6)), Number(lng.toFixed(6))]);
      }
    }
    interpolated.push(parsedCoordinates[parsedCoordinates.length - 1]);
    return interpolated;
  }, [parsedCoordinates]);

  // Route playback controller bar visibility:
  // When vehicle status is STOP (or not actively moving): show playback controller so user can play route simulation
  // When vehicle status is MOVING: hide playback bar
  const showRoutePlayBar = !isMoving && Boolean(activeRoute && parsedCoordinates.length > 0);

  // Parse tolls safely with useMemo
  const routeTolls = React.useMemo<TollGate[]>(() => {
    if (activeRoute?.toll_gates_json) {
      try {
        const parsed = typeof activeRoute.toll_gates_json === 'string'
          ? JSON.parse(activeRoute.toll_gates_json)
          : activeRoute.toll_gates_json;
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      } catch (e) { }
    }
    return manualTolls;
  }, [activeRoute?.toll_gates_json, manualTolls]);

  // Playback state synchronization:
  // When vehicle status is MOVING: start moving ticker along the assigned route
  // When vehicle status is STOP: pause playback at Start Point (0) so user can click "Play Route"
  useEffect(() => {
    if (!vehicle) return;
    if (!isMoving) {
      setIsPlaying(false);
      if (smoothPlaybackCoordinates.length > 0) {
        setPlaybackIndex(0);
      }
    }
  }, [vehicle?.id, isMoving, smoothPlaybackCoordinates.length]);

  // Motion ticker - drives vehicle smoothly along assigned route when in LIVE moving mode OR during Playback Simulation
  useEffect(() => {
    if (!isMoving && !isPlaying) return;
    if (smoothPlaybackCoordinates.length <= 1) return;

    let timeoutId: any = null;
    let isCancelled = false;

    const tick = () => {
      // In live moving mode: smooth 1000ms cadence
      // In replay mode: snappy 250ms scaled by playbackSpeed
      const delayMs = isMoving
        ? 1000
        : Math.max(80, Math.round(250 / (playbackSpeed || 1)));

      timeoutId = setTimeout(() => {
        if (isCancelled) return;
        setPlaybackIndex(prev => {
          const next = prev + 1;
          if (next >= smoothPlaybackCoordinates.length) {
            if (isMoving) {
              return 0; // Loop continuously along the route in live moving mode
            }
            setIsPlaying(false);
            return smoothPlaybackCoordinates.length - 1;
          }
          return next;
        });
        tick();
      }, delayMs);
    };

    tick();

    return () => {
      isCancelled = true;
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [isMoving, isPlaying, playbackSpeed, smoothPlaybackCoordinates.length]);

  const handleResetPlayback = () => {
    setIsPlaying(false);
    setPlaybackIndex(0);
  };

  const handleTakeScreenshot = async () => {
    if (!isAdmin || !screenshotRef.current || !vehicle) return;
    setIsCapturingScreenshot(true);
    setScreenshotToast(null);
    try {
      const mapCenter: [number, number] =
        currentPlaybackPoint ||
        (vehicle.current_lat && Number(vehicle.current_lat) !== 0
          ? [Number(vehicle.current_lat), Number(vehicle.current_lng)]
          : activeRoute?.start_lat
            ? [Number(activeRoute.start_lat), Number(activeRoute.start_lng)]
            : parsedCoordinates.length > 0
              ? parsedCoordinates[0]
              : [21.8974, 82.8]);

      const res = await captureAndSaveVehicleScreenshot({
        containerEl: screenshotRef.current,
        registrationNo: vehicle.registration_no,
        routeCoords: hideRouteLine ? [] : parsedCoordinates,
        routeColor: activeRoute?.route_color || '#1A73E8',
        startPoint: hideRouteLine ? null : memoizedStart,
        endPoint: hideRouteLine ? null : memoizedEnd,
        stoppages: stoppagesWithTimings,
        tollGates: hideRouteLine ? [] : routeTolls,
        vehiclePosition: simulatedVehiclePosition,
        center: mapCenter,
        zoom: activeRoute ? (hideRouteLine ? 11 : 8) : 13
      });

      setScreenshotToast({
        text: res.savedToFolder
          ? `Screenshot saved to ${res.folderName || 'screenshot'}/${res.fileName}`
          : `Screenshot downloaded: ${res.fileName}`
      });
      setTimeout(() => setScreenshotToast(null), 5000);
    } catch (err: any) {
      setScreenshotToast({
        text: err?.message || 'Failed to capture screenshot.',
        isError: true
      });
      setTimeout(() => setScreenshotToast(null), 5000);
    } finally {
      setIsCapturingScreenshot(false);
    }
  };

  // Memoize routes and endpoints BEFORE any early return to strictly adhere to React Rules of Hooks
  const trackingRoutes = React.useMemo(() => {
    if (!activeRoute) return [];
    const cleanRouteName = (activeRoute.route_name || 'Commercial Highway Route')
      .replace(/\s*\(Modified on Map\)/gi, '')
      .replace(/\r?\n/g, ' ');

    return [{
      id: `active-${activeRoute.id}`,
      name: cleanRouteName,
      distanceKm: Number(activeRoute.total_distance_km || 0),
      timeMinutes: Number(activeRoute.estimated_travel_time_min || 0),
      tollGatesCount: routeTolls.length,
      stopsCount: stoppages.length,
      summary: cleanRouteName,
      color: activeRoute.route_color || '#1A73E8',
      coordinates: parsedCoordinates,
      tollGates: routeTolls
    }];
  }, [
    activeRoute?.id,
    activeRoute?.route_name,
    activeRoute?.total_distance_km,
    activeRoute?.estimated_travel_time_min,
    activeRoute?.route_color,
    routeTolls,
    stoppages.length,
    parsedCoordinates
  ]);

  const memoizedStart = React.useMemo(() => {
    if (!activeRoute?.start_lat || !activeRoute?.start_lng) return null;
    return {
      lat: Number(activeRoute.start_lat),
      lng: Number(activeRoute.start_lng),
      name: (activeRoute.start_location_name || 'Start Point').replace(/\r?\n/g, ' ')
    };
  }, [activeRoute?.start_lat, activeRoute?.start_lng, activeRoute?.start_location_name]);

  const memoizedEnd = React.useMemo(() => {
    if (!activeRoute?.end_lat || !activeRoute?.end_lng) return null;
    return {
      lat: Number(activeRoute.end_lat),
      lng: Number(activeRoute.end_lng),
      name: (activeRoute.end_location_name || 'Destination').replace(/\r?\n/g, ' ')
    };
  }, [activeRoute?.end_lat, activeRoute?.end_lng, activeRoute?.end_location_name]);

  // Real-time hardware GPS telemetry polling for IoT devices
  useEffect(() => {
    if (!vehicle?.imei_number) return;
    const interval = setInterval(async () => {
      try {
        const res = await api.getHardwareDeviceLive(vehicle.imei_number);
        if (res?.device && res.device.last_latitude && res.device.last_longitude) {
          setVehicle(prev => {
            if (!prev) return prev;
            return {
              ...prev,
              current_lat: res.device.last_latitude,
              current_lng: res.device.last_longitude,
              current_speed: res.device.last_speed,
              status: res.device.last_speed > 3 ? 'moving' : 'stop'
            };
          });
        }
      } catch (_) {}
    }, 2000);
    return () => clearInterval(interval);
  }, [vehicle?.imei_number]);

  // Determine current simulated position with rock-solid coordinates
  const currentPlaybackPoint: [number, number] | null = React.useMemo(() => {
    if (activeRoute && smoothPlaybackCoordinates.length > 0) {
      const idx = Math.max(0, Math.min(playbackIndex, smoothPlaybackCoordinates.length - 1));
      return smoothPlaybackCoordinates[idx];
    }
    if (vehicle?.current_lat && vehicle?.current_lng && Number(vehicle.current_lat) !== 0) {
      return [Number(vehicle.current_lat), Number(vehicle.current_lng)];
    }
    if (vehicle?.imei_number) {
      return [21.2514, 81.6296];
    }
    // If no active route (vehicle did not run on this selected date), return null so map is completely blank
    if (!activeRoute) return null;
    return null;
  }, [activeRoute, smoothPlaybackCoordinates, playbackIndex, vehicle?.current_lat, vehicle?.current_lng, vehicle?.imei_number]);

  const playbackProgressPercent = activeRoute && smoothPlaybackCoordinates.length > 1
    ? Math.min(100, Math.round((playbackIndex / (smoothPlaybackCoordinates.length - 1)) * 100))
    : 0;

  const simulatedDistanceCoveredKm = activeRoute?.total_distance_km
    ? ((playbackProgressPercent / 100) * Number(activeRoute.total_distance_km)).toFixed(1)
    : '0';

  const simulatedSpeed = (activeRoute && (isMoving || isPlaying)) ? (liveSpeed || Number(vehicle?.current_speed) || 48) : 0;

  // Real-time heading along assigned route tangent
  const currentHeading = React.useMemo(() => {
    if (!smoothPlaybackCoordinates || smoothPlaybackCoordinates.length <= 1) return 0;
    return getHeadingAlongRoute(smoothPlaybackCoordinates, playbackIndex);
  }, [smoothPlaybackCoordinates, playbackIndex]);

  const simulatedVehiclePosition = React.useMemo(() => {
    if (!currentPlaybackPoint || !vehicle) return null;
    const vSpeed = isMoving ? (liveSpeed || Number(vehicle.current_speed) || 48) : (isPlaying ? simulatedSpeed : (Number(vehicle.current_speed) || 0));
    return {
      lat: currentPlaybackPoint[0],
      lng: currentPlaybackPoint[1],
      speed: vSpeed,
      status: (isMoving || isPlaying || vSpeed > 3 || vehicle.status === 'moving') ? 'moving' : 'stop',
      plate: vehicle.registration_no,
      heading: currentHeading || 0
    };
  }, [activeRoute, currentPlaybackPoint, vehicle, isMoving, liveSpeed, isPlaying, simulatedSpeed, currentHeading]);

  // Stoppages with calculated arrival and departure times based on route duration
  const stoppagesWithTimings = React.useMemo(() => {
    let sourceStops: Stoppage[] = stoppages;
    if ((!sourceStops || sourceStops.length === 0) && activeRoute?.stoppages_count && Number(activeRoute.stoppages_count) > 0) {
      const sCount = Number(activeRoute.stoppages_count);
      const coords = parsedCoordinates.length > 2 ? parsedCoordinates : (
        (activeRoute.start_lat && activeRoute.end_lat) ? [
          [Number(activeRoute.start_lat), Number(activeRoute.start_lng)],
          [Number(activeRoute.end_lat), Number(activeRoute.end_lng)]
        ] : []
      );
      sourceStops = [];
      for (let sIdx = 0; sIdx < sCount; sIdx++) {
        const ratio = (sIdx + 1) / (sCount + 1);
        let ptLat = Number(activeRoute.start_lat || 21.25);
        let ptLng = Number(activeRoute.start_lng || 81.56);
        if (coords.length > 2) {
          const pIdx = Math.min(coords.length - 1, Math.max(0, Math.floor(coords.length * ratio)));
          ptLat = coords[pIdx][0];
          ptLng = coords[pIdx][1];
        } else if (activeRoute.start_lat && activeRoute.end_lat) {
          ptLat = Number(activeRoute.start_lat) + ratio * (Number(activeRoute.end_lat) - Number(activeRoute.start_lat));
          ptLng = Number(activeRoute.start_lng) + ratio * (Number(activeRoute.end_lng) - Number(activeRoute.start_lng));
        }
        sourceStops.push({
          id: sIdx + 1,
          sequence_order: sIdx + 1,
          name: `Transit Halt #${sIdx + 1}`,
          address: `Highway Stoppage at ${ptLat.toFixed(4)}, ${ptLng.toFixed(4)}`,
          lat: Number(ptLat.toFixed(5)),
          lng: Number(ptLng.toFixed(5)),
          duration: 15,
          stop_duration_mins: 15
        });
      }
    }

    if (!sourceStops || sourceStops.length === 0) return [];

    const parseTimeToMins = (tStr?: string, defaultMin = 8 * 60): number => {
      if (!tStr) return defaultMin;
      const clean = tStr.trim().toLowerCase();
      const isPM = clean.includes('pm');
      const isAM = clean.includes('am');
      const match = clean.replace(/[^0-9:]/g, '').split(':');
      if (match.length >= 2) {
        let h = parseInt(match[0], 10);
        const m = parseInt(match[1], 10) || 0;
        if (isPM && h < 12) h += 12;
        if (isAM && h === 12) h = 0;
        if (!isNaN(h)) return h * 60 + m;
      }
      return defaultMin;
    };

    const routeStartMins = parseTimeToMins(activeRoute?.start_trip_time, 8 * 60);
    const routeDurationMins = (() => {
      if (activeRoute?.estimated_travel_time_min && Number(activeRoute.estimated_travel_time_min) > 0) {
        return Number(activeRoute.estimated_travel_time_min);
      }
      if (activeRoute?.start_trip_time && activeRoute?.end_trip_time) {
        const sMin = parseTimeToMins(activeRoute.start_trip_time);
        const eMin = parseTimeToMins(activeRoute.end_trip_time);
        if (eMin > sMin) return eMin - sMin;
      }
      if (activeRoute?.total_distance_km && Number(activeRoute.total_distance_km) > 0) {
        return Math.max(60, Math.round((Number(activeRoute.total_distance_km) / 50) * 60));
      }
      return 180;
    })();

    const formatTime = (totalMinutes: number) => {
      const h = Math.floor(totalMinutes / 60) % 24;
      const m = Math.floor(totalMinutes % 60);
      const hr = (h % 12) || 12;
      const ampm = h >= 12 ? 'PM' : 'AM';
      return `${String(hr).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
    };

    const nStops = sourceStops.length;
    return sourceStops.map((s, idx) => {
      const fraction = (idx + 1) / (nStops + 1);
      const arrTotal = Math.round(routeStartMins + fraction * routeDurationMins);
      const durationMins = s.stop_duration_mins || s.duration || Math.min(25, Math.max(10, Math.round(routeDurationMins / (nStops * 4))));
      const depTotal = arrTotal + durationMins;

      return {
        ...s,
        duration: durationMins,
        stop_duration_mins: durationMins,
        arrival_time: formatTime(arrTotal),
        departure_time: formatTime(depTotal)
      };
    });
  }, [stoppages, activeRoute?.stoppages_count, activeRoute?.start_lat, activeRoute?.end_lat, activeRoute?.start_trip_time, activeRoute?.end_trip_time, activeRoute?.estimated_travel_time_min, activeRoute?.total_distance_km, parsedCoordinates]);

  // Safe early returns AFTER all hooks are registered
  if (loading && !vehicle) {
    return (
      <div className="p-12 text-center text-slate-500 text-xs">
        <div className="w-6 h-6 border-2 border-red-600 border-t-transparent rounded-full animate-spin mx-auto mb-2" />
        <p>Loading vehicle telemetry and road routes...</p>
      </div>
    );
  }

  if (!vehicle) {
    return (
      <div className="p-4 sm:p-6 lg:p-7 space-y-4 max-w-7xl mx-auto w-full min-w-0 font-sans">
        <div className="bg-white rounded-3xl border border-slate-200/90 shadow-xs overflow-hidden">
          {/* Header Bar */}
          <div className="p-4 sm:p-5 border-b border-slate-100 flex items-center justify-between flex-wrap gap-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={onBack}
                className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition cursor-pointer"
                title="Go Back"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <div>
                <h1 className="text-base sm:text-lg font-black text-slate-900 tracking-tight flex items-center gap-2">
                  <span>Live Vehicle Tracking</span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-50 text-amber-700 border border-amber-200">
                    No Vehicle Allotted
                  </span>
                </h1>
                <p className="text-xs text-slate-500 font-medium">Real-time GPS telematics & road telemetry map</p>
              </div>
            </div>
          </div>

          {/* Blank Map Container with Centered English Notice Card */}
          <div className="relative w-full h-[580px] bg-slate-100 overflow-hidden">
            <InteractiveMap
              height="580px"
              center={[21.2580, 81.5645]}
              zoom={5}
              routes={[]}
              stoppages={[]}
              tollGates={[]}
              parkingPoints={[]}
              clickMode="none"
            />
            {/* Center Glass Card Notification */}
            <div className="absolute inset-0 z-20 flex items-center justify-center p-4 pointer-events-none">
              <div className="bg-white/95 backdrop-blur-md rounded-3xl p-6 sm:p-8 max-w-md w-full shadow-2xl border border-slate-200 text-center pointer-events-auto animate-in fade-in zoom-in-95 duration-200">
                <div className="w-14 h-14 bg-amber-50 text-amber-600 rounded-2xl flex items-center justify-center mx-auto mb-3 shadow-xs">
                  <Truck className="w-7 h-7" />
                </div>
                <h2 className="text-lg font-black text-slate-900 tracking-tight">No Vehicle Allotted</h2>
                <p className="text-xs font-semibold text-slate-500 mt-2 leading-relaxed">
                  No vehicle has been allotted to this account yet. Please contact your fleet administrator to allocate a vehicle to your account.
                </p>
                <div className="mt-5 pt-4 border-t border-slate-100 flex items-center justify-center gap-2">
                  {vehicleList.length > 0 && onSwitchVehicle ? (
                    <button
                      type="button"
                      onClick={() => onSwitchVehicle(vehicleList[0].id)}
                      className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs transition cursor-pointer"
                    >
                      Open {vehicleList[0].registration_no}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={onBack}
                    className="px-4 py-2 rounded-xl border border-slate-200 text-slate-700 hover:bg-slate-50 font-bold text-xs transition cursor-pointer"
                  >
                    ← Back to Dashboard
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 lg:p-7 space-y-4 max-w-7xl mx-auto w-full min-w-0 font-sans">
      {isAdmin && screenshotToast && (
        <div
          data-screenshot-hide="true"
          className={`p-3 rounded-2xl border text-xs font-bold flex items-center justify-between gap-2 shadow-xs ${
            screenshotToast.isError
              ? 'bg-red-50 border-red-200 text-red-700'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {screenshotToast.isError ? (
              <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
            )}
            <span>{screenshotToast.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setScreenshotToast(null)}
            className="text-xs font-black px-2 py-0.5 rounded-lg hover:bg-black/5 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* ONE LARGE UNIFIED MAIN CONTAINER (ALL-IN-ONE ENTERPRISE LAYOUT) */}
      <div ref={screenshotRef} className="bg-white rounded-3xl border border-slate-200/90 shadow-xs overflow-hidden">
        {/* Section 1: Back Button, Vehicle Switcher & Action Bar */}
        <div className="p-5 sm:p-6 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBack}
              className="p-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 transition shadow-xs cursor-pointer"
              title="Back to Vehicles List"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-xl font-black text-slate-900 tracking-tight font-mono">
                  {vehicle.registration_no}
                </h2>

                {/* Multi-vehicle quick switcher (Searchable: shows only vehicle registration number) */}
                {vehicleList.length > 1 && onSwitchVehicle && (
                  <SearchableSelect
                    options={vehicleList.map((v) => ({
                      value: v.id,
                      label: v.registration_no
                    }))}
                    value={vehicle.id}
                    onChange={(val) => onSwitchVehicle(Number(val))}
                    placeholder="Switch vehicle..."
                    searchPlaceholder="Search vehicle number..."
                    icon={<Truck className="w-3.5 h-3.5 text-slate-500" />}
                    className="w-44 sm:w-56"
                    buttonClassName="py-1 px-2.5 text-xs font-mono font-bold"
                  />
                )}
                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold ${isMoving
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : isStopped
                    ? 'bg-rose-50 text-rose-700 border border-rose-200'
                    : isParking
                      ? 'bg-amber-50 text-amber-700 border border-amber-200'
                      : vehicle.status === 'active'
                        ? 'bg-blue-50 text-blue-700 border border-blue-200'
                        : 'bg-slate-100 text-slate-600 border border-slate-200'
                  }`}>
                  {isMoving && <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500 mr-1 animate-pulse"></span>}
                  {vehicle.status?.toUpperCase()}
                </span>

                {/* Instant Real-Time Operational Status Switcher (Admin Only) */}
                {isAdmin && (
                  <div data-screenshot-hide="true" className="flex items-center gap-1.5 bg-slate-100 px-2 py-0.5 rounded-xl border border-slate-200">
                    <span className="text-[10px] font-bold text-slate-500 uppercase">Set Status:</span>
                    <select
                      value={vehicle.status || 'stop'}
                      onChange={async (e) => {
                        const newStatus = e.target.value;
                        try {
                          await api.updateVehicleStatus(vehicle.id, newStatus);
                          if (activeRoute?.id) {
                            api.updateRouteOperationalStatus(activeRoute.id, newStatus).catch(() => { });
                          }
                          setVehicle(prev => prev ? { ...prev, status: newStatus as any, current_speed: newStatus === 'moving' ? 48 : 0 } : prev);
                          if (activeRoute) {
                            setActiveRoute(prev => prev ? { ...prev, operational_status: newStatus } : null);
                          }
                        } catch (err) {
                          console.error('Failed to update status:', err);
                        }
                      }}
                      className={`text-[11px] font-black px-2 py-0.5 rounded-lg border cursor-pointer focus:outline-none transition ${vehicle.status === 'moving'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : (vehicle.status === 'stop' || vehicle.status === 'stopped')
                          ? 'bg-rose-50 text-rose-700 border border-rose-200'
                          : vehicle.status === 'parking'
                            ? 'bg-amber-50 text-amber-700 border border-amber-200'
                            : 'bg-white text-slate-700 border-slate-200'
                        }`}
                    >
                      <option value="moving">Moving</option>
                      <option value="stop">Stop</option>
                      <option value="parking">Parking</option>
                    </select>
                  </div>
                )}

                <span className="text-xs font-bold text-slate-500">
                  {vehicle.name_model}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {isAdmin && (
              <button
                type="button"
                data-screenshot-hide="true"
                onClick={handleTakeScreenshot}
                disabled={isCapturingScreenshot}
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl shadow-xs transition cursor-pointer whitespace-nowrap flex items-center gap-1.5 disabled:opacity-60"
                title="Capture full-size screenshot & save to Desktop/screenshot folder"
              >
                <Camera className={`w-3.5 h-3.5 text-emerald-400 ${isCapturingScreenshot ? 'animate-pulse' : ''}`} />
                <span>{isCapturingScreenshot ? 'Capturing...' : 'Screenshot'}</span>
              </button>
            )}

            {isAdmin && onPlanRoute && (
              <button
                type="button"
                data-screenshot-hide="true"
                onClick={() => onPlanRoute(vehicle.id)}
                className="px-4 py-2 bg-[#E60012] hover:bg-[#CC0010] text-white font-bold text-xs rounded-xl shadow-xs transition cursor-pointer whitespace-nowrap"
              >
                Modify Route on Map
              </button>
            )}

            <button
              type="button"
              onClick={() => fetchVehicleDetails(vehicleId)}
              className="p-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 transition cursor-pointer shadow-xs"
              title="Refresh Telemetry"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Thin divider with light red 10% opacity */}
        <div className="border-t border-[#E60012]/10" />

        {/* Section 2: Filter Period Bar */}
        <div className="p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-slate-50/40">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <div className="flex items-center gap-1.5 font-bold text-slate-700">
              <Calendar className="w-4 h-4 text-[#0F172A]" />
              <span>Filter Period:</span>
            </div>

            <div className="flex items-center gap-1.5 bg-white px-2.5 py-1.5 rounded-xl border border-slate-200 shadow-2xs">
              <span className="text-[10px] font-bold text-slate-400 uppercase">From:</span>
              <input
                type="date"
                value={fromDate}
                onChange={(e) => handleDateChange(e.target.value)}
                className="bg-transparent font-mono text-slate-800 focus:outline-none text-xs"
              />
              <span className="text-slate-300 mx-0.5">|</span>
              <input
                type="text"
                value={fromTime}
                onChange={(e) => handleTimeChange(e.target.value, true)}
                placeholder="Loading Time"
                title="Loading Time (Start Time)"
                className="w-20 bg-transparent font-mono text-slate-800 focus:outline-none text-xs"
              />
            </div>

            <div className="flex items-center gap-1.5 bg-white px-2.5 py-1.5 rounded-xl border border-slate-200 shadow-2xs">
              <span className="text-[10px] font-bold text-slate-400 uppercase">To:</span>
              <input
                type="date"
                value={toDate}
                onChange={(e) => handleDateChange(e.target.value)}
                className="bg-transparent font-mono text-slate-800 focus:outline-none text-xs"
              />
              <span className="text-slate-300 mx-0.5">|</span>
              <input
                type="text"
                value={toTime}
                onChange={(e) => handleTimeChange(e.target.value, false)}
                placeholder="Unloading Time"
                title="Unloading Time (End Time)"
                className="w-20 bg-transparent font-mono text-slate-800 focus:outline-none text-xs"
              />
            </div>

            {/* Quick presets */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setPeriod('today');
                  const todayStr = new Date().toISOString().split('T')[0];
                  handleDateChange(todayStr);
                }}
                className={`px-3 py-1.5 rounded-xl font-bold text-xs transition cursor-pointer ${period === 'today' ? 'bg-white text-slate-900 border border-slate-300 shadow-2xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => {
                  setPeriod('7days');
                  const now = new Date();
                  const pastDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
                  const todayStr = now.toISOString().split('T')[0];
                  const found = allTrips.find((t: any) => {
                    const d1 = normalizeToYMD(t.trip_date || (t.created_at ? t.created_at.split('T')[0] : ''));
                    return d1 >= pastDate && d1 <= todayStr;
                  });
                  if (found) {
                    handleDateChange(found.trip_date || pastDate);
                  } else {
                    setSelectedDate(todayStr);
                    setFromDate(todayStr);
                    setToDate(todayStr);
                    setActiveRoute(null);
                    setStoppages([]);
                    setManualTolls([]);
                  }
                }}
                className={`px-3 py-1.5 rounded-xl font-bold text-xs transition cursor-pointer ${period === '7days' ? 'bg-white text-slate-900 border border-slate-300 shadow-2xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
              >
                7 Days
              </button>
              <button
                type="button"
                onClick={() => {
                  setPeriod('30days');
                  const now = new Date();
                  const pastDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
                  const todayStr = now.toISOString().split('T')[0];
                  const found = allTrips.find((t: any) => {
                    const d1 = normalizeToYMD(t.trip_date || (t.created_at ? t.created_at.split('T')[0] : ''));
                    return d1 >= pastDate && d1 <= todayStr;
                  });
                  if (found) {
                    handleDateChange(found.trip_date || pastDate);
                  } else {
                    setSelectedDate(todayStr);
                    setFromDate(todayStr);
                    setToDate(todayStr);
                    setActiveRoute(null);
                    setStoppages([]);
                    setManualTolls([]);
                  }
                }}
                className={`px-3 py-1.5 rounded-xl font-bold text-xs transition cursor-pointer ${period === '30days' ? 'bg-white text-slate-900 border border-slate-300 shadow-2xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
              >
                30 Days
              </button>
            </div>

            {/* Same Date Multiple Trips Quick Switcher */}
            {tripsOnSelectedDate.length > 1 && (
              <div className="flex items-center gap-1.5 flex-wrap pl-2 border-l border-slate-200">
                <span className="text-[11px] font-bold text-slate-600 flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5 text-[#E60012]" />
                  <span>Trips ({tripsOnSelectedDate.length}):</span>
                </span>
                {tripsOnSelectedDate.map((tr: any, idx: number) => {
                  const isCurrent = activeRoute && String(activeRoute.id) === String(tr.id);
                  const s12 = formatTimeTo12Hour(tr.start_trip_time) || tr.start_trip_time || '08:00 AM';
                  const e12 = formatTimeTo12Hour(tr.end_trip_time) || tr.end_trip_time || '06:00 PM';
                  return (
                    <button
                      key={tr.id}
                      type="button"
                      onClick={() => selectTrip(tr)}
                      className={`px-2.5 py-1 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer shadow-2xs ${
                        isCurrent
                          ? 'bg-[#E60012] text-white shadow-xs font-black'
                          : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                      }`}
                      title={`Switch to Trip #${idx + 1} (${s12} to ${e12})`}
                    >
                      <span>Trip #{idx + 1}</span>
                      <span className={`font-mono text-[10px] ${isCurrent ? 'text-white/90' : 'text-slate-500'}`}>({s12} → {e12})</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {isAdmin && (
            <div data-screenshot-hide="true" className="flex items-center gap-2 self-end lg:self-auto text-xs">
              <button
                type="button"
                onClick={() => alert('Exporting PDF Telemetry Report...')}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-white hover:bg-slate-50 hover:text-[#0F172A] text-slate-700 font-bold rounded-xl border border-slate-200 transition cursor-pointer shadow-2xs"
              >
                <Download className="w-3.5 h-3.5 text-[#0F172A]" />
                <span>Export PDF</span>
              </button>
            </div>
          )}
        </div>

        {/* Thin divider with light red 10% opacity */}
        <div className="border-t border-[#E60012]/10" />

        {/* Section 3: Landscape Information Panel (Horizontal Arrangement) */}
        <div className="p-5 sm:p-6 space-y-5">
          {/* Single Plain Telemetry Overview Card (Speed, Fuel Type, Ignition Status, Trip, Date, Total Distance, Vehicle No, Address) */}
          <div className="bg-white rounded-2xl border border-slate-200/90 shadow-2xs p-4 sm:p-5">
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 sm:gap-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-100">
              {/* 1. Vehicle No */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Vehicle No</span>
                <span className="font-mono font-black text-slate-900 text-sm block truncate mt-1">
                  {vehicle.registration_no}
                </span>
                {vehicle.imei_number && (
                  <span className="inline-flex items-center gap-1 mt-0.5 text-[9px] font-mono font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                    <span>IMEI: {vehicle.imei_number}</span>
                  </span>
                )}
              </div>

              {/* 2. Speed */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Speed</span>
                <div className="flex items-baseline gap-1 mt-1">
                  <span className="font-mono font-black text-slate-900 text-sm">
                    {activeRoute && isLiveMovingMode ? liveSpeed : (Number(vehicle.current_speed) || 0)}
                  </span>
                  <span className="text-[10px] font-bold text-slate-400">KM/H</span>
                  {(isLiveMovingMode || (Number(vehicle.current_speed) || 0) > 3) && <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse ml-0.5"></span>}
                </div>
              </div>

              {/* 3. Fuel Type */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Fuel Type</span>
                <span className="font-bold text-slate-800 text-xs sm:text-sm block truncate mt-1">
                  {vehicle.fuel_type || 'Diesel'}
                </span>
              </div>

              {/* 4. Ignition Status */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Ignition Status</span>
                <div className="mt-1 flex items-center gap-1.5">
                  <span className={`inline-block w-2 h-2 rounded-full ${(activeRoute && (isLiveMovingMode || isMoving)) || (Number(vehicle.current_speed) > 3) ? 'bg-emerald-500 animate-pulse' : 'bg-slate-300'}`} />
                  <span className={`font-black text-xs ${(activeRoute && (isLiveMovingMode || isMoving)) || (Number(vehicle.current_speed) > 3) ? 'text-emerald-700' : 'text-slate-500'}`}>
                    {(activeRoute && (isLiveMovingMode || isMoving)) || (Number(vehicle.current_speed) > 3) ? 'ON' : 'OFF'}
                  </span>
                </div>
              </div>

              {/* 5. Trip */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Trip</span>
                <span className="font-bold text-slate-800 text-xs block truncate mt-1" title={activeRoute?.route_name?.replace(/\s*\(Modified on Map\)/gi, '') || 'Completed Trip'}>
                  {activeRoute?.route_name?.replace(/\s*\(Modified on Map\)/gi, '') || 'Completed Trip'}
                </span>
              </div>

              {/* 6. Date & Loading Timings */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Date & Timings</span>
                <span className="font-mono font-black text-slate-900 text-xs block truncate mt-1">
                  {activeRoute?.trip_date ? formatToDMY(activeRoute.trip_date) : (fromDate ? formatToDMY(fromDate) : '-')}
                </span>
                <span className="font-mono font-bold text-emerald-700 text-[10px] block truncate mt-0.5" title={`Loading: ${activeRoute?.start_trip_time || fromTime} | Unloading: ${activeRoute?.end_trip_time || toTime}`}>
                  {activeRoute?.start_trip_time ? `${formatTimeTo12Hour(activeRoute.start_trip_time)} → ${formatTimeTo12Hour(activeRoute.end_trip_time)}` : (fromTime && toTime ? `${fromTime} → ${toTime}` : '-')}
                </span>
              </div>

              {/* 7. Total Distance */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Total Distance</span>
                <div className="flex items-baseline gap-1 mt-1">
                  {isLiveMovingMode ? (
                    <span className="font-mono font-bold text-slate-400 text-xs italic">--</span>
                  ) : (
                    <>
                      <span className="font-mono font-black text-slate-900 text-sm">
                        {activeRoute ? (activeRoute.total_distance_km || 0) : 0}
                      </span>
                      <span className="text-[10px] font-bold text-slate-400">KM</span>
                    </>
                  )}
                </div>
              </div>

              {/* 8. Duration */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Duration</span>
                <div className="flex items-baseline gap-1 mt-1">
                  <span className="font-mono font-black text-purple-700 text-sm">
                    {(() => {
                      const mins = Number(activeRoute?.estimated_travel_time_min || 0);
                      if (mins > 0) {
                        return `${Math.floor(mins / 60)}h ${mins % 60}m`;
                      }
                      return '--';
                    })()}
                  </span>
                </div>
              </div>

              {/* 9. Stoppages */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Stoppages</span>
                <div className="flex items-baseline gap-1 mt-1">
                  <span className="font-mono font-black text-amber-600 text-sm">
                    {stoppages.length || activeRoute?.stoppages_count || 0}
                  </span>
                  <span className="text-[10px] font-bold text-slate-400">STOPS</span>
                </div>
              </div>

              {/* 10. Address */}
              <div className="pt-2 sm:pt-0 sm:pl-3 first:pl-0 first:pt-0">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Address</span>
                <span className="font-medium text-slate-700 text-xs block truncate mt-1" title={activeRoute?.start_location_name || vehicle.location || 'Raipur, Chhattisgarh'}>
                  {activeRoute?.start_location_name || vehicle.location || 'Raipur, Chhattisgarh'}
                </span>
              </div>
            </div>
          </div>

          {/* Full-Width Route Map Section */}
          <div className="flex flex-col space-y-3">
            {/* No Active Route Banner (Admin Only) */}
            {isAdmin && !activeRoute && !vehicle?.imei_number && (
              <div className="mb-4 p-4 rounded-2xl bg-amber-50/80 border border-amber-200/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center font-bold shrink-0">
                    <Navigation className="w-5 h-5 text-amber-700" />
                  </div>
                  <div>
                    <h4 className="font-extrabold text-slate-900 text-xs">No Active Route Allotted Yet</h4>
                    <p className="text-[11px] text-slate-600 mt-0.5">
                      This vehicle has not been assigned a road corridor. Allot a route with GPS Excel import, stoppages, and FASTag toll pricing.
                    </p>
                  </div>
                </div>

                {onPlanRoute && (
                  <button
                    type="button"
                    onClick={() => onPlanRoute(vehicle.id)}
                    className="px-4 py-2 bg-[#E60012] hover:bg-[#CC0010] text-white font-bold text-xs rounded-xl shadow-xs transition flex items-center justify-center gap-1.5 shrink-0 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>+ Allot Route for {vehicle.registration_no}</span>
                  </button>
                )}
              </div>
            )}

            {/* Clean Neutral Banner for Regular Users */}
            {!isAdmin && !activeRoute && !vehicle?.imei_number && (
              <div className="mb-4 p-4 rounded-2xl bg-slate-50 border border-slate-200 flex items-center gap-3 text-xs">
                <div className="w-9 h-9 rounded-xl bg-slate-100 text-slate-600 flex items-center justify-center font-bold shrink-0">
                  <Navigation className="w-4 h-4 text-slate-500" />
                </div>
                <div>
                  <h4 className="font-extrabold text-slate-800 text-xs">No Journey Recorded</h4>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    No active trip recorded for this vehicle on the selected date.
                  </p>
                </div>
              </div>
            )}

            {/* Live Hardware GPS Active Banner for IoT Trackers */}
            {!activeRoute && vehicle?.imei_number && (
              <div className="mb-4 p-4 rounded-2xl bg-emerald-50/80 border border-emerald-200/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center font-bold shrink-0">
                    <Radio className="w-5 h-5 text-emerald-700 animate-pulse" />
                  </div>
                  <div>
                    <h4 className="font-extrabold text-emerald-950 text-xs flex items-center gap-2">
                      <span>Live Hardware GPS Tracking Active</span>
                      <span className="px-2 py-0.5 rounded-full text-[9px] font-black uppercase bg-emerald-100 text-emerald-800 border border-emerald-300">
                        TCP Telemetry
                      </span>
                    </h4>
                    <p className="text-[11px] text-emerald-700 mt-0.5">
                      Transmitting real-time GPS coordinates for IMEI <strong className="font-mono">{vehicle.imei_number}</strong>.
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 self-start sm:self-auto font-mono text-[11px]">
                  <span className="px-3 py-1.5 rounded-xl bg-white border border-emerald-200 text-slate-800 font-bold shadow-2xs">
                    Coordinates: {Number(vehicle.current_lat || 21.2514).toFixed(4)}, {Number(vehicle.current_lng || 81.6296).toFixed(4)}
                  </span>
                </div>
              </div>
            )}

            {/* VEHICLE ROUTE PLAYBACK CONTROLLER BAR (Simulation & Replay for Completed/Stopped Trips - Available in both Admin and User Logins) */}
            {showRoutePlayBar && (
              <div className="mb-3.5 p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/90 shadow-2xs space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${isPlaying ? 'bg-emerald-500' : 'bg-slate-400'}`} />
                    <span className="text-xs font-black uppercase tracking-wider text-slate-900">
                      Route Motion Playback Simulation
                    </span>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border tabular-nums ${isPlaying
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : playbackIndex === smoothPlaybackCoordinates.length - 1
                        ? 'bg-blue-50 text-blue-700 border-blue-200'
                        : 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}>
                      {isPlaying ? `Moving • ${simulatedSpeed} km/h` : playbackIndex === smoothPlaybackCoordinates.length - 1 ? 'Trip Completed' : 'Paused / Standby'}
                    </span>
                  </div>

                  <div className="flex items-center gap-3 text-xs">
                    <div className="flex items-center gap-1 font-mono font-bold text-slate-700">
                      <span className="text-slate-400 font-normal">{isMoving ? 'Transit Status:' : 'Covered:'}</span>
                      {isMoving ? (
                        <span className="text-emerald-700 font-black">Live Moving On-Road ({liveSpeed} km/h)</span>
                      ) : (
                        <>
                          <span className="text-slate-900 font-black tabular-nums min-w-[3.2rem] text-right inline-block">{simulatedDistanceCoveredKm}</span>
                          <span className="text-slate-400">/ {activeRoute.total_distance_km} KM</span>
                          <span className="text-[10px] text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-full font-bold ml-1 tabular-nums min-w-[2.6rem] text-center inline-block">
                            {playbackProgressPercent}%
                          </span>
                        </>
                      )}
                    </div>

                    {activeRoute.trip_date && (
                      <div className="hidden sm:flex items-center gap-1.5 text-[11px] text-slate-600 font-mono bg-white px-2.5 py-1 rounded-xl border border-slate-200 shadow-2xs">
                        <Calendar className="w-3.5 h-3.5 text-red-500" />
                        <span className="font-bold">{activeRoute.trip_date}{activeRoute.end_trip_date && activeRoute.end_trip_date !== activeRoute.trip_date ? ` → ${activeRoute.end_trip_date}` : ''}</span>
                        <span className="text-slate-300">|</span>
                        <span>{activeRoute.start_trip_time || '08:00'} - {activeRoute.end_trip_time || '18:00'}</span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Progress Scrub Slider */}
                <div className="space-y-1">
                  <input
                    type="range"
                    min="0"
                    max={Math.max(1, smoothPlaybackCoordinates.length - 1)}
                    value={playbackIndex}
                    onChange={(e) => setPlaybackIndex(Number(e.target.value))}
                    className="w-full h-1.5 bg-slate-200 rounded-lg appearance-none cursor-pointer accent-[#E60012]"
                  />
                </div>

                {/* Playback Controls & Speed Buttons */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-[#E2E8F0]">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (playbackIndex >= smoothPlaybackCoordinates.length - 1) {
                          setPlaybackIndex(0);
                        }
                        setIsPlaying(!isPlaying);
                      }}
                      className="px-3.5 py-1.5 rounded-xl bg-[#E60012] hover:bg-[#CC0010] text-white font-bold text-xs flex items-center gap-1.5 transition shadow-xs cursor-pointer"
                    >
                      {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                      <span>{isPlaying ? 'Pause' : playbackIndex >= smoothPlaybackCoordinates.length - 1 ? 'Replay Trip' : 'Play Route'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleResetPlayback}
                      className="p-1.5 rounded-xl bg-white hover:bg-slate-100 text-slate-600 border border-[#E2E8F0] text-xs transition cursor-pointer"
                      title="Reset to Start Point"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {/* Speed Multiplier Options */}
                  <div className="flex items-center gap-1 text-xs">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mr-1">Speed:</span>
                    {[1, 2, 4, 8].map(speed => (
                      <button
                        key={speed}
                        type="button"
                        onClick={() => setPlaybackSpeed(speed)}
                        className={`px-2.5 py-0.5 rounded-lg font-mono font-bold text-[11px] transition cursor-pointer ${playbackSpeed === speed
                          ? 'bg-[#0F172A] text-white shadow-2xs'
                          : 'bg-white hover:bg-slate-100 text-slate-600 border border-[#E2E8F0]'
                          }`}
                      >
                        {speed === 1 ? '1x (Calm)' : `${speed}x`}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            <div className="flex-1 min-h-[500px] relative">
              <div data-screenshot-map="true" className="w-full">
                <ErrorBoundary title="Live Telemetry & Road Map">
                  <InteractiveMap
                    height="520px"
                    center={currentPlaybackPoint || (vehicle.current_lat && Number(vehicle.current_lat) !== 0 ? [Number(vehicle.current_lat), Number(vehicle.current_lng)] : (activeRoute?.start_lat ? [Number(activeRoute.start_lat), Number(activeRoute.start_lng)] : (parsedCoordinates.length > 0 ? parsedCoordinates[0] : [21.8974, 82.8000])))}
                    zoom={activeRoute ? (hideRouteLine ? 11 : 8) : 13}
                    routes={hideRouteLine ? [] : trackingRoutes}
                    selectedRouteId={hideRouteLine ? '' : (activeRoute ? `active-${activeRoute.id}` : '')}
                    vehiclePosition={simulatedVehiclePosition}
                    startPoint={hideRouteLine ? null : memoizedStart}
                    endPoint={hideRouteLine ? null : memoizedEnd}
                    stoppages={stoppagesWithTimings}
                    tollGates={hideRouteLine ? [] : routeTolls}
                    hideEditTools={true}
                    hideBreadcrumbs={true}
                  />
                </ErrorBoundary>
              </div>

              {/* Blank Map Notification Banner when no route is allotted on the selected date */}
              {!activeRoute && (
                <div className="absolute inset-0 bg-slate-900/15 backdrop-blur-[2px] rounded-2xl flex flex-col items-center justify-center p-6 text-center pointer-events-none z-10">
                  <div className="bg-white/95 backdrop-blur-md rounded-2xl shadow-xl border border-slate-200/90 p-6 max-w-md space-y-3 pointer-events-auto">
                    <div className="w-12 h-12 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto border border-amber-200">
                      <AlertCircle className="w-6 h-6 text-amber-600" />
                    </div>
                    <div>
                      <h4 className="text-sm font-black text-slate-900">
                        No Trip Found on {effectiveDate ? formatToDMY(effectiveDate) : 'this Date'} {fromTime ? `(${fromTime})` : ''}
                      </h4>
                      <p className="text-xs text-slate-500 mt-1">
                        Is date aur time par is vehicle ka koi trip record nahi mila. Kripya valid date ya time select karein.
                      </p>
                    </div>
                    {allTrips.length > 0 && (
                      <div className="pt-2 flex flex-wrap justify-center gap-1.5">
                        <span className="text-[10px] font-bold text-slate-400 block w-full">Available Journey Dates:</span>
                        {Array.from(new Set(allTrips.map((t: any) => normalizeToYMD(t.trip_date || (t.created_at ? t.created_at.split('T')[0] : ''))).filter(Boolean))).slice(0, 20).map((d: any) => (
                          <button
                            key={d}
                            type="button"
                            onClick={() => handleDateChange(d)}
                            className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-[#E60012] hover:text-white text-slate-700 font-mono text-[11px] font-bold transition cursor-pointer"
                          >
                            {formatToDMY(d)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Route Leg Legend / Live Status Indicator */}
            <div className="mt-4 pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between text-xs font-semibold text-slate-600 gap-3">
              {isLiveMovingMode ? (
                <div className="flex items-center gap-2">
                  <span className="inline-block w-2.5 h-2.5 rounded-full bg-emerald-500 animate-ping" />
                  <span className="font-extrabold text-emerald-700">Vehicle Moving Live On-Road</span>
                  <span className="text-slate-300">•</span>
                  <span className="font-mono text-slate-700 font-bold">Speed: {liveSpeed} km/h</span>
                </div>
              ) : (
                <div className="flex items-center gap-4">
                  <div className="flex items-center gap-1.5">
                    <Flag className="w-3.5 h-3.5 text-emerald-600 fill-emerald-500" />
                    <span className="font-bold text-slate-800">Start (Green Flag)</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Flag className="w-3.5 h-3.5 text-red-600 fill-red-500" />
                    <span className="font-bold text-slate-800">Destination (Red Flag)</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="w-3 h-3 rounded-full bg-orange-500"></span>
                    <span>Stoppage Point</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="w-3 h-3 rounded-full bg-amber-500"></span>
                    <span>Toll Plaza</span>
                  </div>
                </div>
              )}

              <div className="flex items-center gap-1.5 text-slate-600 font-bold">
                <span className={`w-2 h-2 rounded-full ${isMoving ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500'}`}></span>
                <span>{isMoving ? 'Live GPS Moving Mode' : 'Stationary / Parked Mode'}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
