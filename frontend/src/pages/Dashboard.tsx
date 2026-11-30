import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import { api } from '../api/client';
import { DashboardStats, Vehicle, AlternativeRoute } from '../types';
import { InteractiveMap } from '../components/InteractiveMap';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { SearchableSelect } from '../components/SearchableSelect';
import { getHeadingAlongRoute } from '../utils/routePolylineUtils';
import {
  Truck,
  Activity,
  CheckCircle,
  XCircle,
  Search,
  MapPin,
  Compass,
  History,
  Calendar,
  X,
  RefreshCw,
  AlertCircle,
  Clock,
  Filter
} from 'lucide-react';

function normalizeToYMD(rawDate?: string | null): string {
  if (!rawDate) return '';
  const str = String(rawDate).trim();
  if (str.includes(',')) {
    const p0 = str.split(',')[0].trim();
    if (p0) return normalizeToYMD(p0);
  }
  const parts = str.split(/[-/]/);
  if (parts.length === 3) {
    if (parts[0].length === 4) {
      return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
    }
    if (parts[2].length === 4) {
      return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
    }
  }
  if (str.includes('T')) {
    return str.split('T')[0];
  }
  return str;
}

function formatToDMY(rawDate?: string | null): string {
  if (!rawDate) return '';
  const str = String(rawDate).trim();
  if (str.includes(',')) {
    const p0 = str.split(',')[0].trim();
    if (p0) return formatToDMY(p0);
  }
  const parts = str.split(/[-/]/);
  if (parts.length === 3) {
    if (parts[0].length === 4) {
      return `${parts[2].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[0]}`;
    }
    if (parts[2].length === 4) {
      return `${parts[0].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[2]}`;
    }
  }
  return str;
}

function timeToMinutes(timeStr?: string | null): number | null {
  if (!timeStr) return null;
  const s = String(timeStr).trim().toLowerCase();
  const match = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?$/);
  if (!match) return null;
  let h = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const ampm = match[3];
  if (ampm === 'pm' && h < 12) h += 12;
  if (ampm === 'am' && h === 12) h = 0;
  return h * 60 + m;
}

interface DashboardProps {
  onNavigateTab: (tab: string) => void;
  onViewVehicle: (vehicleId: number, trip?: any, source?: 'assigned-vehicle' | 'trip-history') => void;
  initialUserTab?: 'vehicle' | 'history';
  isLiveUserView?: boolean;
}

export const Dashboard: React.FC<DashboardProps> = ({
  onNavigateTab,
  onViewVehicle,
  initialUserTab = 'vehicle',
  isLiveUserView = false
}) => {
  const { isAdmin } = useAuth();
  const isUserMode = !isAdmin || isLiveUserView;

  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [userActiveTab, setUserActiveTab] = useState<'vehicle' | 'history'>(initialUserTab);

  // States for Admin Live User View preview
  const [userList, setUserList] = useState<any[]>([]);
  const [selectedUserId, setSelectedUserId] = useState<number | null>(null);

  useEffect(() => {
    if (initialUserTab) {
      setUserActiveTab(initialUserTab);
    }
  }, [initialUserTab]);

  // Vehicle Trip History States (Date-Wise)
  const [historyModalVehicle, setHistoryModalVehicle] = useState<Vehicle | null>(null);
  const [vehicleHistoryTrips, setVehicleHistoryTrips] = useState<any[]>([]);
  const [loadingHistory, setLoadingHistory] = useState<boolean>(false);
  const [userVehicleTrips, setUserVehicleTrips] = useState<any[]>([]);

  // Dedicated Vehicle & Date/Time Filter States for User Dashboard
  const [filterVehicleId, setFilterVehicleId] = useState<number | null>(null);
  const [filterVehicleTrips, setFilterVehicleTrips] = useState<any[]>([]);
  const [filterStartDate, setFilterStartDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [filterStartTime, setFilterStartTime] = useState('12:00 AM');
  const [filterEndDate, setFilterEndDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [filterEndTime, setFilterEndTime] = useState('11:59 PM');
  const [selectedFilterTripId, setSelectedFilterTripId] = useState<number | null>(null);

  useEffect(() => {
    if (vehicles.length > 0) {
      if (!filterVehicleId || !vehicles.some(v => v.id === filterVehicleId)) {
        setFilterVehicleId(vehicles[0].id);
      }
    } else {
      setFilterVehicleId(null);
      setFilterVehicleTrips([]);
    }
  }, [vehicles]);

  useEffect(() => {
    if (filterVehicleId) {
      api.getVehicleTrips(filterVehicleId)
        .then((trips) => {
          const list = trips || [];
          setFilterVehicleTrips(list);
          if (list.length > 0) {
            const latestTrip = list[0];
            const d = normalizeToYMD(latestTrip.trip_date || (latestTrip.created_at ? latestTrip.created_at.split('T')[0] : ''));
            if (d) {
              setFilterStartDate(d);
              setFilterEndDate(d);
            }
            if (latestTrip.start_trip_time) {
              setFilterStartTime(latestTrip.start_trip_time);
            }
            if (latestTrip.end_trip_time) {
              setFilterEndTime(latestTrip.end_trip_time);
            }
            setSelectedFilterTripId(latestTrip.id);
          }
        })
        .catch(() => setFilterVehicleTrips([]));
    }
  }, [filterVehicleId]);

  // Filter matching trips based on vehicle, date range and time range
  const matchingFilterTrips = useMemo(() => {
    if (!filterVehicleTrips || filterVehicleTrips.length === 0) return [];
    const sDate = normalizeToYMD(filterStartDate);
    const eDate = normalizeToYMD(filterEndDate) || sDate;
    const filterStartMin = timeToMinutes(filterStartTime);
    const filterEndMin = timeToMinutes(filterEndTime);

    return filterVehicleTrips.filter((trip: any) => {
      const tripSD = normalizeToYMD(trip.trip_date || (trip.created_at ? trip.created_at.split('T')[0] : ''));
      const tripED = normalizeToYMD(trip.end_trip_date || trip.trip_date || tripSD);

      // Date check
      if (sDate && tripED && tripED < sDate) return false;
      if (eDate && tripSD && tripSD > eDate) return false;

      // Time check (when dates match and specific times are given)
      if (sDate === eDate && tripSD === tripED && filterStartMin != null && filterEndMin != null) {
        if (filterStartMin === 0 && filterEndMin >= 1439) return true;
        const tripSMin = timeToMinutes(trip.start_trip_time);
        const tripEMin = timeToMinutes(trip.end_trip_time);
        if (tripSMin != null && tripEMin != null) {
          if (tripEMin < filterStartMin || tripSMin > filterEndMin) return false;
        }
      }

      return true;
    });
  }, [filterVehicleTrips, filterStartDate, filterEndDate, filterStartTime, filterEndTime]);

  const currentMatchingTrip = useMemo(() => {
    if (matchingFilterTrips.length === 0) return null;
    return matchingFilterTrips.find(t => t.id === selectedFilterTripId) || matchingFilterTrips[0];
  }, [matchingFilterTrips, selectedFilterTripId]);

  const selectedFilterVehicle = useMemo(() => {
    return vehicles.find(v => v.id === filterVehicleId) || vehicles[0] || null;
  }, [vehicles, filterVehicleId]);

  const fetchData = async (overrideUserId?: number) => {
    try {
      setLoading(true);

      if (isLiveUserView) {
        // Admin inspecting Live User View:
        let currentUid = overrideUserId !== undefined ? overrideUserId : selectedUserId;
        let users = userList;
        if (users.length === 0) {
          const uRes = await api.getUsers().catch(() => []);
          const regUsers = (uRes || []).filter((u: any) => u.role !== 'admin');
          setUserList(regUsers);
          users = regUsers;
        }

        // By default in Live User View, do not show any vehicle until a user is explicitly chosen
        if (!currentUid) {
          setVehicles([]);
          setStats({
            totalVehicles: 0,
            movingVehicles: 0,
            activeVehicles: 0,
            inactiveVehicles: 0,
            avgSpeed: 0,
            totalUsers: users.length,
            totalRoutes: 0
          });
          setUserVehicleTrips([]);
          return;
        }

        // Fetch vehicles assigned to this specific user
        const vehList = await api.getVehicles({ userId: String(currentUid) }).catch(() => []);
        const uniqueVehList = Array.from(new Map((vehList || []).map((v: Vehicle) => [v.id, v])).values());
        setVehicles(uniqueVehList);

        // Compute User Dashboard stats
        const uTotal = uniqueVehList.length;
        const uMoving = uniqueVehList.filter(v => v.status === 'moving').length;
        const uActive = uniqueVehList.filter(v => v.status === 'active').length;
        const uInactive = uniqueVehList.filter(v => v.status === 'inactive' || v.status === 'stop' || v.status === 'stopped').length;
        setStats({
          totalVehicles: uTotal,
          movingVehicles: uMoving,
          activeVehicles: uActive,
          inactiveVehicles: uInactive,
          avgSpeed: 0,
          totalUsers: 1,
          totalRoutes: 0
        });

        // Fetch date-wise recorded trips for this user's vehicle
        if (uniqueVehList.length > 0) {
          const trips = await api.getVehicleTrips(uniqueVehList[0].id).catch(() => []);
          setUserVehicleTrips(trips || []);
        } else {
          setUserVehicleTrips([]);
        }
      } else {
        const [statsData, vehList] = await Promise.all([
          api.getStats(),
          api.getVehicles()
        ]);
        setStats(statsData.stats);
        const uniqueVehList = Array.from(new Map((vehList || []).map((v: Vehicle) => [v.id, v])).values());
        setVehicles(uniqueVehList);

        // If user has allocated vehicles, fetch trips for date-wise history showcase
        if (!isAdmin && vehList && vehList.length > 0) {
          api.getVehicleTrips(vehList[0].id)
            .then(trips => setUserVehicleTrips(trips || []))
            .catch(() => { });
        }
      }
    } catch (err) {
      console.error('Failed to load fleet dashboard:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleUserChange = (newUid: number | null) => {
    setSelectedUserId(newUid);
    fetchData(newUid === null ? 0 : newUid);
  };

  useEffect(() => {
    fetchData();
  }, [isAdmin, isLiveUserView]);

  const handleOpenHistoryModal = async (v: Vehicle) => {
    setHistoryModalVehicle(v);
    setLoadingHistory(true);
    try {
      const [trips, vehData] = await Promise.all([
        api.getVehicleTrips(v.id).catch(() => []),
        api.getVehicle(v.id).catch(() => null)
      ]);
      const list = [...(trips || [])];
      if (vehData?.activeRoute && !list.some((t: any) => String(t.id) === String(vehData.activeRoute.id))) {
        list.unshift(vehData.activeRoute);
      }
      const seenTripIds = new Set<string>();
      const uniqueList = list.filter((t: any) => {
        if (!t || !t.id) return false;
        const key = String(t.id);
        if (seenTripIds.has(key)) return false;
        seenTripIds.add(key);
        return true;
      });
      setVehicleHistoryTrips(uniqueList);
    } catch (e) {
      setVehicleHistoryTrips([]);
    } finally {
      setLoadingHistory(false);
    }
  };

  const handleActivateHistoricalTrip = async (routeId: number) => {
    try {
      await api.activateVehicleTrip(routeId);
      if (historyModalVehicle) {
        const updated = await api.getVehicleTrips(historyModalVehicle.id);
        setVehicleHistoryTrips(updated || []);
      }
      fetchData();
    } catch (err: any) {
      alert('Failed to activate trip: ' + err.message);
    }
  };

  const handleViewHistoricalTripOnMap = (trip: any, targetVehicleId: number) => {
    setHistoryModalVehicle(null);
    onViewVehicle(targetVehicleId, trip, 'trip-history');
  };

  // Group trips date-wise for user dashboard view
  const userTripsByDate = useMemo(() => {
    const groups: { [date: string]: any[] } = {};
    userVehicleTrips.forEach(t => {
      const rawDate = t.trip_date || (t.created_at ? t.created_at.split('T')[0] : 'Today');
      if (!groups[rawDate]) groups[rawDate] = [];
      groups[rawDate].push(t);
    });
    return groups;
  }, [userVehicleTrips]);

  // Group modal trips date-wise
  const modalTripsByDate = useMemo(() => {
    const groups: { [date: string]: any[] } = {};
    vehicleHistoryTrips.forEach(t => {
      const rawDate = t.trip_date || (t.created_at ? t.created_at.split('T')[0] : 'Today');
      if (!groups[rawDate]) groups[rawDate] = [];
      groups[rawDate].push(t);
    });
    return groups;
  }, [vehicleHistoryTrips]);

  const total = stats?.totalVehicles ?? vehicles.length;
  const moving = stats?.movingVehicles ?? vehicles.filter(v => v.status === 'moving').length;
  const active = stats?.activeVehicles ?? vehicles.filter(v => v.status === 'active').length;
  const inactive = stats?.inactiveVehicles ?? vehicles.filter(v => v.status === 'inactive').length;

  const filteredVehicles = vehicles.filter(v => {
    const matchesSearch = searchTerm === '' ||
      v.registration_no.toLowerCase().includes(searchTerm.toLowerCase()) ||
      v.name_model.toLowerCase().includes(searchTerm.toLowerCase()) ||
      (v.owner_name && v.owner_name.toLowerCase().includes(searchTerm.toLowerCase()));
    const matchesStatus = statusFilter === 'all' || v.status === statusFilter;
    return matchesSearch && matchesStatus;
  });

  // Memoize routes for dashboard live map preview
  const dashboardRoutes: AlternativeRoute[] = useMemo(() => {
    return vehicles
      .filter(v => (v as any).overview_polyline)
      .map(v => {
        let coords: [number, number][] = [];
        const raw = (v as any).overview_polyline;
        try {
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed)) {
            coords = parsed.map((p: any): [number, number] => Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p.lat), Number(p.lng)])
              .filter((c: [number, number]): boolean => !isNaN(c[0]) && !isNaN(c[1]));
          }
        } catch (e) {
          coords = [];
        }
        if (coords.length < 2 && (v as any).start_lat && (v as any).end_lat) {
          coords = [
            [Number((v as any).start_lat), Number((v as any).start_lng)],
            [Number((v as any).end_lat), Number((v as any).end_lng)]
          ];
        }
        return {
          id: `route-${v.id}`,
          name: (v.route_name || `${v.registration_no} Corridor`).replace(/\r?\n/g, ' '),
          distanceKm: Number((v as any).total_distance_km || 0),
          timeMinutes: Number((v as any).estimated_travel_time_min || 0),
          tollGatesCount: 0,
          stopsCount: 0,
          summary: v.route_name || 'Active Highway Corridor',
          color: (v as any).route_color || '#E60012',
          coordinates: coords
        };
      })
      .filter(r => r.coordinates.length >= 2);
  }, [vehicles]);

  const [animIndex, setAnimIndex] = useState(0);

  // Animate moving vehicles smoothly along route coordinates (random 3-4s interval)
  useEffect(() => {
    const hasMoving = vehicles.some(v => v.status === 'moving');
    if (!hasMoving) return;

    let timeoutId: any = null;
    let isCancelled = false;

    const tick = () => {
      const delayMs = 1200; // Smooth 1.2 second cadence along road
      timeoutId = setTimeout(() => {
        if (isCancelled) return;
        setAnimIndex(prev => prev + 1);
        tick();
      }, delayMs);
    };

    tick();

    return () => {
      isCancelled = true;
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [vehicles]);

  const userVehiclePosition = useMemo(() => {
    if (vehicles.length === 0) return null;
    const v = vehicles[0];
    const coords = dashboardRoutes[0]?.coordinates || [];

    if (coords.length > 0) {
      if (v.status === 'moving') {
        const currIdx = animIndex % coords.length;
        const pt = coords[currIdx];
        const heading = getHeadingAlongRoute(coords, currIdx);
        return {
          lat: pt[0],
          lng: pt[1],
          speed: v.current_speed && v.current_speed > 0 ? v.current_speed : 48,
          status: 'moving',
          plate: v.registration_no,
          heading
        };
      } else {
        // Vehicle is NOT moving: position truck at the END POINT of the route
        const endPt = coords[coords.length - 1];
        const heading = getHeadingAlongRoute(coords, coords.length - 1);
        return {
          lat: endPt[0],
          lng: endPt[1],
          speed: 0,
          status: v.status || 'stopped',
          plate: v.registration_no,
          heading
        };
      }
    }

    if (!v.current_lat || !v.current_lng) return null;
    return {
      lat: Number(v.current_lat),
      lng: Number(v.current_lng),
      speed: v.current_speed || 0,
      status: v.status || 'active',
      plate: v.registration_no
    };
  }, [vehicles, dashboardRoutes, animIndex]);

  const userStartPoint = useMemo(() => {
    if (vehicles.length === 0 || !(vehicles[0] as any).start_lat) return null;
    return {
      lat: Number((vehicles[0] as any).start_lat),
      lng: Number((vehicles[0] as any).start_lng),
      name: ((vehicles[0] as any).start_location_name || 'Start Point').replace(/\r?\n/g, ' ')
    };
  }, [vehicles]);

  const userEndPoint = useMemo(() => {
    if (vehicles.length === 0 || !(vehicles[0] as any).end_lat) return null;
    return {
      lat: Number((vehicles[0] as any).end_lat),
      lng: Number((vehicles[0] as any).end_lng),
      name: ((vehicles[0] as any).end_location_name || 'Destination').replace(/\r?\n/g, ' ')
    };
  }, [vehicles]);

  const mapCenter: [number, number] = useMemo(() => {
    if (vehicles.length > 0 && vehicles[0].current_lat && Number(vehicles[0].current_lat) !== 0) {
      return [Number(vehicles[0].current_lat), Number(vehicles[0].current_lng)];
    }
    if (dashboardRoutes.length > 0 && dashboardRoutes[0].coordinates.length > 0) {
      return dashboardRoutes[0].coordinates[0];
    }
    return [21.8974, 82.8000];
  }, [vehicles, dashboardRoutes]);

  return (
    <div className="p-4 sm:p-6 lg:p-7 max-w-7xl mx-auto space-y-5 sm:space-y-6">
      {/* ONE LARGE UNIFIED MAIN CONTAINER (ALL-IN-ONE ENTERPRISE LAYOUT) */}
      <div className="bg-white rounded-3xl border border-slate-200/90 shadow-xs overflow-hidden">
        {/* Live User View - User Switcher Banner */}
        {isLiveUserView && (
          <div className="p-4 sm:px-6 bg-slate-50/90 border-b border-slate-200/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-slate-900 text-white flex items-center justify-center font-bold text-xs shrink-0 shadow-2xs">
                <Truck className="w-4 h-4 text-white" />
              </div>
              <div>
                <h3 className="font-extrabold text-xs sm:text-sm text-slate-900">
                  Live User View
                </h3>
                <p className="text-[11px] text-slate-500 font-medium">
                  {selectedUserId 
                    ? `Showing live fleet for user: ${userList.find(u => u.id === selectedUserId)?.name || selectedUserId}`
                    : 'By default, no vehicle is displayed. Please select a user to inspect their fleet.'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 self-start sm:self-auto w-full sm:w-80">
              <label htmlFor="live-user-select" className="text-xs font-bold text-slate-700 whitespace-nowrap shrink-0">
                Select Fleet User:
              </label>
              <SearchableSelect
                id="live-user-select"
                options={[
                  { value: '', label: '-- Choose User (None by Default) --' },
                  ...userList.map((u: any) => ({
                    value: u.id,
                    label: u.name,
                    subLabel: u.company_name || u.phone || u.email,
                    badge: u.role === 'admin' ? 'Admin' : 'User'
                  }))
                ]}
                value={selectedUserId || ''}
                onChange={(val) => {
                  const numVal = val ? Number(val) : null;
                  handleUserChange(numVal);
                }}
                placeholder="-- Choose User --"
                searchPlaceholder="Search user name or company..."
                className="w-full"
                buttonClassName="py-1 px-3 bg-white border-slate-300 font-bold"
              />
            </div>
          </div>
        )}

        {/* Section 1: Fleet Operational Overview (4 Metrics inside unified container) */}
        <div className="p-5 sm:p-6 grid grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-6">
          {/* Total Fleet */}
          <div className="flex items-center justify-between p-3 rounded-2xl bg-slate-50/70 border border-slate-100">
            <div>
              <span className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-400">Total Fleet</span>
              <div className="text-xl sm:text-2xl font-black text-slate-900 tracking-tight mt-0.5 font-mono">{total}</div>
              <p className="text-[10px] sm:text-[11px] text-slate-400 mt-0.5 font-medium">{isUserMode ? 'Assigned units' : 'Registered units'}</p>
            </div>
            <div className="w-8 h-8 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
              <Truck className="w-4 h-4" />
            </div>
          </div>

          {/* In Transit */}
          <div className="flex items-center justify-between p-3 rounded-2xl bg-slate-50/70 border border-slate-100">
            <div>
              <span className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-400">In Transit</span>
              <div className="text-xl sm:text-2xl font-black text-emerald-600 tracking-tight mt-0.5 font-mono">{moving}</div>
              <p className="text-[10px] sm:text-[11px] text-emerald-600/80 mt-0.5 font-medium">Moving on active routes</p>
            </div>
            <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
              <Activity className="w-4 h-4" />
            </div>
          </div>

          {/* Ready / Available */}
          <div className="flex items-center justify-between p-3 rounded-2xl bg-slate-50/70 border border-slate-100">
            <div>
              <span className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-400">Available / Idle</span>
              <div className="text-xl sm:text-2xl font-black text-blue-600 tracking-tight mt-0.5 font-mono">{active}</div>
              <p className="text-[10px] sm:text-[11px] text-slate-400 mt-0.5 font-medium">Ready for allocation</p>
            </div>
            <div className="w-8 h-8 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
              <CheckCircle className="w-4 h-4" />
            </div>
          </div>

          {/* Stopped / Inactive */}
          <div className="flex items-center justify-between p-3 rounded-2xl bg-slate-50/70 border border-slate-100">
            <div>
              <span className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-400">Stopped / Inactive</span>
              <div className="text-xl sm:text-2xl font-black text-slate-700 tracking-tight mt-0.5 font-mono">{inactive}</div>
              <p className="text-[10px] sm:text-[11px] text-slate-400 mt-0.5 font-medium">Standby / Stopped</p>
            </div>
            <div className="w-8 h-8 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
              <XCircle className="w-4 h-4" />
            </div>
          </div>
        </div>

        {/* Thin divider with light red 10% opacity */}
        <div className="border-t border-[#E60012]/10" />

        {/* User Dashboard Tab Switcher: [ Assigned Vehicle ] and [ Trip History ] */}
        {isUserMode && (
          <div className="px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 bg-white">
            <div className="flex items-center gap-1.5 p-1 bg-slate-100 rounded-2xl border border-slate-200/80">
              <button
                type="button"
                onClick={() => setUserActiveTab('vehicle')}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-black transition cursor-pointer ${userActiveTab === 'vehicle'
                    ? 'bg-white text-slate-900 shadow-xs border border-slate-200'
                    : 'text-slate-500 hover:text-slate-800'
                  }`}
              >
                <Truck className={`w-3.5 h-3.5 ${userActiveTab === 'vehicle' ? 'text-[#E60012]' : 'text-slate-400'}`} />
                <span>Assigned Vehicle</span>
                <span className="text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-slate-100 text-slate-600 font-bold">
                  {vehicles.length}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setUserActiveTab('history')}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-black transition cursor-pointer ${userActiveTab === 'history'
                    ? 'bg-white text-slate-900 shadow-xs border border-slate-200'
                    : 'text-slate-500 hover:text-slate-800'
                  }`}
              >
                <History className={`w-3.5 h-3.5 ${userActiveTab === 'history' ? 'text-[#E60012]' : 'text-slate-400'}`} />
                <span>Trip History</span>
                {userVehicleTrips.length > 0 && (
                  <span className="text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-[#E60012] text-white font-bold">
                    {userVehicleTrips.length}
                  </span>
                )}
              </button>
            </div>

            <div className="hidden sm:flex items-center gap-2 text-xs text-slate-400">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
              <span className="font-semibold text-slate-600">
                {userActiveTab === 'vehicle' ? 'Live Telemetry Active' : 'Date-Wise Recorded Journeys'}
              </span>
            </div>
          </div>
        )}

        {/* Date, Time & Vehicle Filter Bar (Requested by user below Assigned Vehicle / Trip History tabs) */}
        {isUserMode && vehicles.length > 0 && (
          <div className="px-4 sm:px-6 py-4 bg-slate-50/70 border-b border-slate-200/80 space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              {/* Left: Vehicle Selector Dropdown */}
              <div className="flex items-center gap-2">
                <span className="text-xs font-black text-slate-700 whitespace-nowrap flex items-center gap-1.5">
                  <Truck className="w-3.5 h-3.5 text-slate-600" />
                  <span>Select Vehicle:</span>
                </span>
                <SearchableSelect
                  options={vehicles.map(v => ({
                    value: v.id,
                    label: v.registration_no
                  }))}
                  value={filterVehicleId || (vehicles[0]?.id ?? '')}
                  onChange={(val) => {
                    const targetId = Number(val);
                    setFilterVehicleId(targetId);
                  }}
                  placeholder="Select vehicle..."
                  searchPlaceholder="Search vehicle number..."
                  className="w-48 sm:w-56"
                  buttonClassName="py-1.5 px-3 text-xs font-mono font-bold bg-white border-slate-300 shadow-2xs"
                />
              </div>

              {/* Right: From Date/Time, To Date/Time & Presets */}
              <div className="flex flex-wrap items-center gap-2">
                {/* Start Date & Time */}
                <div className="flex items-center gap-1.5 bg-white px-2.5 py-1.5 rounded-xl border border-slate-200 shadow-2xs text-xs">
                  <span className="font-bold text-slate-500 text-[10px] uppercase tracking-wider">Start:</span>
                  <input
                    type="date"
                    value={filterStartDate}
                    onChange={(e) => setFilterStartDate(e.target.value)}
                    className="bg-transparent font-mono text-slate-800 focus:outline-none text-xs cursor-pointer"
                    title="Start Date"
                  />
                  <span className="text-slate-300">|</span>
                  <input
                    type="text"
                    value={filterStartTime}
                    onChange={(e) => setFilterStartTime(e.target.value)}
                    placeholder="12:00 AM"
                    className="w-20 bg-transparent font-mono text-slate-800 focus:outline-none text-xs"
                    title="Start / Loading Time"
                  />
                </div>

                {/* End Date & Time */}
                <div className="flex items-center gap-1.5 bg-white px-2.5 py-1.5 rounded-xl border border-slate-200 shadow-2xs text-xs">
                  <span className="font-bold text-slate-500 text-[10px] uppercase tracking-wider">End:</span>
                  <input
                    type="date"
                    value={filterEndDate}
                    onChange={(e) => setFilterEndDate(e.target.value)}
                    className="bg-transparent font-mono text-slate-800 focus:outline-none text-xs cursor-pointer"
                    title="End Date"
                  />
                  <span className="text-slate-300">|</span>
                  <input
                    type="text"
                    value={filterEndTime}
                    onChange={(e) => setFilterEndTime(e.target.value)}
                    placeholder="11:59 PM"
                    className="w-20 bg-transparent font-mono text-slate-800 focus:outline-none text-xs"
                    title="End / Unloading Time"
                  />
                </div>

                {/* Quick Presets */}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      const todayStr = new Date().toISOString().split('T')[0];
                      setFilterStartDate(todayStr);
                      setFilterEndDate(todayStr);
                      setFilterStartTime('12:00 AM');
                      setFilterEndTime('11:59 PM');
                    }}
                    className="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 shadow-2xs transition cursor-pointer"
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const now = new Date();
                      const pastDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
                      const todayStr = now.toISOString().split('T')[0];
                      setFilterStartDate(pastDate);
                      setFilterEndDate(todayStr);
                      setFilterStartTime('12:00 AM');
                      setFilterEndTime('11:59 PM');
                    }}
                    className="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 shadow-2xs transition cursor-pointer"
                  >
                    7 Days
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (filterVehicleTrips.length > 0) {
                        const latest = filterVehicleTrips[0];
                        const d = normalizeToYMD(latest.trip_date || (latest.created_at ? latest.created_at.split('T')[0] : ''));
                        if (d) {
                          setFilterStartDate(d);
                          setFilterEndDate(d);
                        }
                        setFilterStartTime(latest.start_trip_time || '12:00 AM');
                        setFilterEndTime(latest.end_trip_time || '11:59 PM');
                        setSelectedFilterTripId(latest.id);
                      }
                    }}
                    className="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 shadow-2xs transition cursor-pointer"
                  >
                    Latest Trip
                  </button>
                </div>
              </div>
            </div>

            {/* Filter Result: Matching Trip Card OR No Trip Card */}
            {currentMatchingTrip ? (
              <div className="p-3.5 sm:p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="space-y-1.5 flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-black text-slate-900 font-mono text-sm tracking-tight">
                      {selectedFilterVehicle?.registration_no}
                    </span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                      {currentMatchingTrip.is_active ? '● Active Trip' : 'Completed Trip'}
                    </span>
                    {matchingFilterTrips.length > 1 && (
                      <div className="flex items-center gap-1 ml-1">
                        {matchingFilterTrips.map((t, idx) => (
                          <button
                            key={t.id || idx}
                            type="button"
                            onClick={() => setSelectedFilterTripId(t.id)}
                            className={`px-2 py-0.5 rounded-md text-[10px] font-bold font-mono transition cursor-pointer ${
                              t.id === currentMatchingTrip.id
                                ? 'bg-red-600 text-white shadow-2xs'
                                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                            }`}
                          >
                            Trip #{idx + 1} ({t.start_trip_time || '08:00 AM'})
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <p className="font-extrabold text-xs text-slate-800 truncate">
                    {currentMatchingTrip.route_name || `${currentMatchingTrip.start_location_name} → ${currentMatchingTrip.end_location_name}`}
                  </p>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
                    <span className="flex items-center gap-1">
                      <Calendar className="w-3 h-3 text-slate-400" />
                      <span>Loading:</span>
                      <strong className="text-slate-700">{formatToDMY(currentMatchingTrip.trip_date)} ({currentMatchingTrip.start_trip_time || '08:00 AM'})</strong>
                    </span>
                    <span className="flex items-center gap-1">
                      <Calendar className="w-3 h-3 text-slate-400" />
                      <span>Unloading:</span>
                      <strong className="text-slate-700">{formatToDMY(currentMatchingTrip.end_trip_date || currentMatchingTrip.trip_date)} ({currentMatchingTrip.end_trip_time || '06:00 PM'})</strong>
                    </span>
                    <span>Distance: <strong className="text-slate-700">{currentMatchingTrip.total_distance_km || 0} KM</strong></span>
                    <span>Duration: <strong className="text-slate-700">{currentMatchingTrip.estimated_travel_time_min ? `${Math.floor(currentMatchingTrip.estimated_travel_time_min / 60)}h ${currentMatchingTrip.estimated_travel_time_min % 60}m` : (currentMatchingTrip.duration_text || '-')}</strong></span>
                  </div>
                </div>

                {/* Action Buttons */}
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedFilterVehicle) {
                        onViewVehicle(selectedFilterVehicle.id, currentMatchingTrip, 'trip-history');
                      }
                    }}
                    className="px-4 py-2 rounded-xl bg-[#E60012] hover:bg-red-700 text-white text-xs font-black transition flex items-center gap-1.5 shadow-xs cursor-pointer"
                  >
                    <MapPin className="w-3.5 h-3.5 text-white" />
                    <span>Map View</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (selectedFilterVehicle) {
                        handleOpenHistoryModal(selectedFilterVehicle);
                      }
                    }}
                    className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition flex items-center gap-1.5 cursor-pointer"
                  >
                    <History className="w-3.5 h-3.5 text-slate-500" />
                    <span>History</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2.5 text-amber-900">
                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                  <div>
                    <span className="font-bold">No trip found for {selectedFilterVehicle?.registration_no || 'selected vehicle'}</span> on {filterStartDate ? formatToDMY(filterStartDate) : 'selected date'} {filterStartTime !== '12:00 AM' ? `(${filterStartTime} - ${filterEndTime})` : ''}.
                    <p className="text-[11px] text-amber-700 mt-0.5">No recorded journey was scheduled in this time slot.</p>
                  </div>
                </div>
                {filterVehicleTrips.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const latest = filterVehicleTrips[0];
                      const d = normalizeToYMD(latest.trip_date || (latest.created_at ? latest.created_at.split('T')[0] : ''));
                      if (d) {
                        setFilterStartDate(d);
                        setFilterEndDate(d);
                      }
                      setFilterStartTime(latest.start_trip_time || '12:00 AM');
                      setFilterEndTime(latest.end_trip_time || '11:59 PM');
                      setSelectedFilterTripId(latest.id);
                    }}
                    className="shrink-0 px-3 py-1 bg-amber-200/80 hover:bg-amber-300 text-amber-900 rounded-lg font-bold text-xs transition cursor-pointer"
                  >
                    Show Latest Recorded Trip ({formatToDMY(filterVehicleTrips[0]?.trip_date)})
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Section 2: Fleet Vehicles Section (Visible for Admin OR when user is on 'vehicle' tab) */}
        {(!isUserMode || userActiveTab === 'vehicle') && (
          <>
            {/* Section Controls Bar */}
            <div className="p-4 sm:p-5 flex flex-col md:flex-row md:items-center justify-between gap-3 bg-slate-50/40">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-extrabold text-slate-900 tracking-tight">
                  {isUserMode ? 'My Assigned Vehicle' : 'Vehicle Fleet & Allocations'}
                </h2>
                <span className="text-[10px] font-mono text-slate-500 bg-slate-100 px-2 py-0.5 rounded-full font-bold">
                  {filteredVehicles.length} Units
                </span>
              </div>

              {/* Search & Status Filters */}
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative flex items-center min-w-[200px]">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 pointer-events-none" />
                  <input
                    type="text"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    placeholder="Search vehicle or user..."
                    className="w-full pl-8 pr-3 py-1.5 rounded-xl border border-slate-200 text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-slate-400"
                  />
                </div>

                <div className="flex items-center gap-1 bg-slate-50 p-0.5 rounded-xl border border-slate-200 text-xs">
                  <button
                    type="button"
                    onClick={() => setStatusFilter('all')}
                    className={`px-2.5 py-1 rounded-lg font-bold transition text-[11px] ${statusFilter === 'all' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                      }`}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    onClick={() => setStatusFilter('moving')}
                    className={`px-2.5 py-1 rounded-lg font-bold transition text-[11px] ${statusFilter === 'moving' ? 'bg-[#E60012] text-white shadow-xs' : 'text-slate-500 hover:text-slate-900'
                      }`}
                  >
                    Moving
                  </button>
                  <button
                    type="button"
                    onClick={() => setStatusFilter('active')}
                    className={`px-2.5 py-1 rounded-lg font-bold transition text-[11px] ${statusFilter === 'active' ? 'bg-[#E60012] text-white shadow-xs' : 'text-slate-500 hover:text-slate-900'
                      }`}
                  >
                    Idle
                  </button>
                </div>
              </div>
            </div>

            {/* Thin divider with light red 10% opacity */}
            <div className="border-t border-[#E60012]/10" />

            {/* Vehicles Table / Cards */}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="bg-slate-50/70 border-b border-slate-200/80 text-slate-400 font-bold uppercase tracking-wider text-[10px]">
                    <th className="py-3 px-4">Vehicle</th>
                    <th className="py-3 px-4">Driver / User</th>
                    <th className="py-3 px-4">Type</th>
                    <th className="py-3 px-4">Speed</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4">Route</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredVehicles.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-12 text-center text-slate-400 text-xs">
                        {isLiveUserView && !selectedUserId ? (
                          <div className="space-y-2 max-w-sm mx-auto">
                            <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center mx-auto text-slate-400">
                              <Truck className="w-5 h-5 text-slate-500" />
                            </div>
                            <p className="font-bold text-slate-700 text-xs">No Vehicle Selected</p>
                            <p className="text-[11px] text-slate-400">
                              Live User View defaults to no vehicle. Select a user from the dropdown above to view their fleet.
                            </p>
                          </div>
                        ) : searchTerm ? (
                          `No vehicles found matching "${searchTerm}".`
                        ) : (
                          'No vehicles assigned to this account.'
                        )}
                      </td>
                    </tr>
                  ) : (
                    filteredVehicles.map((v) => {
                      const isMoving = v.status === 'moving';
                      return (
                        <tr key={v.id} className="hover:bg-slate-50/70 transition">
                          {/* Vehicle Number & Model */}
                          <td className="py-3.5 px-4">
                            <div className="flex items-center gap-3">
                              <div className="w-8 h-8 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center font-bold text-xs shrink-0">
                                <Truck className="w-4 h-4 text-slate-600" />
                              </div>
                              <div>
                                <p className="font-extrabold text-slate-900 font-mono text-xs">{v.registration_no}</p>
                                <p className="text-[11px] text-slate-400">{v.name_model}</p>
                              </div>
                            </div>
                          </td>

                          {/* Driver / User */}
                          <td className="py-3.5 px-4">
                            <p className="font-bold text-slate-800 text-xs">{v.owner_name || 'Unassigned'}</p>
                            <p className="text-[10px] text-slate-400 font-mono">{v.device_id}</p>
                          </td>

                          {/* Type */}
                          <td className="py-3.5 px-4 font-medium text-slate-600 text-xs">
                            {v.vehicle_type}
                          </td>

                          {/* Speed */}
                          <td className="py-3.5 px-4 font-mono font-bold text-xs">
                            {isMoving ? (
                              <span className="text-emerald-600">{v.current_speed} KM/H</span>
                            ) : (
                              <span className="text-slate-400">0 KM/H</span>
                            )}
                          </td>

                          {/* Status Pill */}
                          <td className="py-3.5 px-4">
                            <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-bold ${isMoving
                                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                : v.status === 'active'
                                  ? 'bg-blue-50 text-blue-700 border border-blue-200'
                                  : (v.status === 'stop' || v.status === 'stopped')
                                    ? 'bg-amber-50 text-amber-700 border border-amber-200'
                                    : 'bg-slate-100 text-slate-600 border border-slate-200'
                              }`}>
                              {isMoving && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
                              {(v.status === 'stop' || v.status === 'stopped') && <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />}
                              {isMoving ? 'On Tracking' : v.status === 'active' ? 'Ready' : (v.status === 'stop' || v.status === 'stopped') ? 'Stopped' : 'Inactive'}
                            </span>
                          </td>

                          {/* Assigned Route */}
                          <td className="py-3.5 px-4">
                            {v.route_name ? (
                              <button
                                type="button"
                                onClick={() => onViewVehicle(v.id, null, 'assigned-vehicle')}
                                className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 font-bold text-[11px] border border-red-200 transition cursor-pointer max-w-[210px] text-left"
                                title="Click to view route on map"
                              >
                                <MapPin className="w-3.5 h-3.5 text-red-600 shrink-0" />
                                <span className="truncate">{v.route_name.replace(/\s*\(Modified on Map\)/gi, '')}</span>
                              </button>
                            ) : (
                              <span className="text-[11px] text-slate-400 italic">Standby (No active trip)</span>
                            )}
                          </td>

                          {/* Actions */}
                          <td className="py-3.5 px-4 text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => onViewVehicle(v.id, null, 'assigned-vehicle')}
                                className="px-2.5 py-1.5 rounded-xl bg-[#E60012] hover:bg-[#CC0010] text-white font-bold text-xs transition border border-transparent flex items-center gap-1.5 cursor-pointer shadow-2xs"
                                title="View Live Map & Route Details"
                              >
                                <MapPin className="w-3.5 h-3.5 text-red-200" />
                                <span>Map View</span>
                              </button>

                              {/* Date-wise History Button (Admin & User) */}
                              <button
                                type="button"
                                onClick={() => {
                                  if (isUserMode) {
                                    api.getVehicleTrips(v.id)
                                      .then(trips => setUserVehicleTrips(trips || []))
                                      .catch(() => {});
                                    setUserActiveTab('history');
                                  } else {
                                    handleOpenHistoryModal(v);
                                  }
                                }}
                                className="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs flex items-center gap-1.5 transition shadow-2xs cursor-pointer border border-slate-200"
                                title="View Date-wise Trip History & Recorded Logs"
                              >
                                <History className="w-3.5 h-3.5 text-slate-600" />
                                <span>History</span>
                              </button>

                              {!isUserMode && (
                                <button
                                  type="button"
                                  onClick={() => onNavigateTab('routes')}
                                  className="px-2.5 py-1.5 rounded-xl text-slate-700 hover:text-slate-900 hover:bg-slate-100 font-bold text-xs transition border border-slate-200 flex items-center gap-1 cursor-pointer"
                                  title="Plan Route"
                                >
                                  <Compass className="w-3.5 h-3.5 text-slate-500" />
                                  <span>Plan</span>
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}

        {/* Date-Wise Vehicle Journey Logs & Trip History Section (For Regular User View & Admin Live User View) */}
        {isUserMode && userActiveTab === 'history' && (
          <div>
            <div className="p-5 sm:p-6 space-y-4">
              <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-xl bg-slate-900 text-white flex items-center justify-center font-bold">
                    <History className="w-4 h-4 text-white" />
                  </div>
                  <div>
                    <h3 className="font-extrabold text-sm text-slate-900">
                      Vehicle Journey Logs & Date-Wise Trip History
                    </h3>
                    <p className="text-xs text-slate-400 font-medium">
                      {vehicles.length > 0 ? `${(vehicles.find(v => v.id === userVehicleTrips[0]?.vehicle_id) || vehicles[0]).registration_no} • ${userVehicleTrips.length} Total Trips Recorded` : 'No vehicle assigned to this account'}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {vehicles.length > 1 && (
                    <SearchableSelect
                      options={vehicles.map((v) => ({
                        value: v.id,
                        label: v.registration_no,
                        subLabel: v.name_model,
                        badge: v.vehicle_type
                      }))}
                      value={userVehicleTrips[0]?.vehicle_id || vehicles[0].id}
                      onChange={(val) => {
                        const targetId = Number(val);
                        api.getVehicleTrips(targetId)
                          .then(trips => setUserVehicleTrips(trips || []))
                          .catch(() => {});
                      }}
                      placeholder="Select vehicle..."
                      searchPlaceholder="Search vehicle..."
                      className="w-48 sm:w-60"
                      buttonClassName="py-1 px-2.5 text-xs font-mono font-bold"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => setUserActiveTab('vehicle')}
                    className="px-3 py-1 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition flex items-center gap-1.5 cursor-pointer"
                    title="Switch to My Assigned Vehicle"
                  >
                    <Truck className="w-3.5 h-3.5 text-slate-500" />
                    <span>View Assigned Vehicle</span>
                  </button>
                  {vehicles.length > 0 && (
                    <button
                      type="button"
                      onClick={() => handleOpenHistoryModal(vehicles[0])}
                      className="px-3 py-1 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition flex items-center gap-1.5 cursor-pointer shadow-xs"
                    >
                      <Calendar className="w-3.5 h-3.5 text-slate-300" />
                      <span>Full Modal</span>
                    </button>
                  )}
                </div>
              </div>

              {vehicles.length === 0 ? (
                <div className="py-12 text-center text-slate-400 text-xs">
                  No vehicle or recorded journeys found for this user account.
                </div>
              ) : userVehicleTrips.length === 0 ? (
                <div className="py-8 text-center text-slate-400 text-xs">
                  No recorded trips found for {vehicles[0].registration_no} yet.
                </div>
              ) : (
                <div className="space-y-4">
                  {Object.entries(userTripsByDate).map(([dateStr, dateTrips]) => (
                    <div key={dateStr} className="space-y-2">
                      <div className="flex items-center gap-2 text-xs font-black text-slate-700 px-1">
                        <Calendar className="w-3.5 h-3.5 text-[#E60012]" />
                        <span>{dateStr}</span>
                        <span className="text-[10px] font-mono text-slate-400 font-bold bg-slate-100 px-2 py-0.5 rounded-full">
                          {dateTrips.length} {dateTrips.length === 1 ? 'Trip' : 'Trips'}
                        </span>
                      </div>

                      <div className="flex flex-col gap-2">
                        {dateTrips.map((trip: any, idx: number) => {
                          const isActive = trip.is_active === 1 || trip.is_active === true;
                          return (
                            <div
                              key={trip.id || idx}
                              className={`p-2.5 sm:p-3 rounded-xl border transition-all ${isActive
                                  ? 'bg-emerald-50/40 border-emerald-300 shadow-2xs'
                                  : 'bg-white border-slate-200 hover:border-slate-300'
                                }`}
                            >
                              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                {/* Left: Corridor & Route Info */}
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2 mb-1">
                                    <span className="font-bold text-xs text-slate-900 truncate">
                                      {trip.route_name || `Trip #${idx + 1}`}
                                    </span>
                                    <span className="text-[9px] font-bold bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full border border-slate-200 shrink-0">
                                      Completed
                                    </span>
                                  </div>

                                  {trip.start_location_name && !trip.start_location_name.toLowerCase().startsWith('point #') && !trip.end_location_name?.toLowerCase().startsWith('point #') ? (
                                    <p className="text-[11px] text-slate-600 truncate">
                                      <span className="font-semibold text-slate-800">
                                        {trip.start_location_name} → {trip.end_location_name}
                                      </span>
                                    </p>
                                  ) : (trip.start_trip_time || trip.end_trip_time) ? (
                                    <p className="text-[11px] font-mono text-slate-500 truncate">
                                      <span>Timing: {trip.start_trip_time || '08:00 AM'} - {trip.end_trip_time || '06:00 PM'}</span>
                                    </p>
                                  ) : null}
                                </div>

                                {/* Right: Metrics & Action Buttons */}
                                <div className="flex flex-wrap items-center gap-2 sm:gap-3 shrink-0">
                                  <div className="flex items-center gap-1.5 text-[10px] font-mono text-slate-600">
                                    <span className="bg-slate-50 px-2 py-1 rounded-lg border border-slate-200">
                                      <strong className="text-slate-900 font-sans">{trip.total_distance_km || 0}</strong> KM
                                    </span>
                                    <span className="bg-slate-50 px-2 py-1 rounded-lg border border-slate-200">
                                      ~<strong className="text-slate-900 font-sans">{Math.floor((trip.estimated_travel_time_min || 180) / 60)}h {(trip.estimated_travel_time_min || 180) % 60}m</strong>
                                    </span>
                                    {trip.total_tolls_amount > 0 && (
                                      <span className="bg-slate-50 px-2 py-1 rounded-lg border border-slate-200">
                                        ₹<strong className="text-slate-900 font-sans">{trip.total_tolls_amount}</strong>
                                      </span>
                                    )}
                                    <span className="bg-slate-50 px-2 py-1 rounded-lg border border-slate-200">
                                      <strong className="text-slate-900 font-sans">{(() => {
                                        if (trip.stoppages_count && Number(trip.stoppages_count) > 0) return trip.stoppages_count;
                                        if (trip.waypoints_json) {
                                          try {
                                            const wp = typeof trip.waypoints_json === 'string' ? JSON.parse(trip.waypoints_json) : trip.waypoints_json;
                                            if (Array.isArray(wp) && wp.length > 0) return wp.length;
                                          } catch (_) {}
                                        }
                                        return 0;
                                      })()}</strong> Stops
                                    </span>
                                  </div>

                                  <div className="flex items-center gap-1.5 ml-auto sm:ml-0">
                                    <button
                                      type="button"
                                      onClick={() => handleViewHistoricalTripOnMap(trip, vehicles[0].id)}
                                      className="px-2.5 py-1 rounded-lg bg-[#E60012] hover:bg-[#CC0010] text-white font-bold text-[11px] flex items-center gap-1 transition shadow-2xs cursor-pointer shrink-0"
                                    >
                                      <MapPin className="w-3 h-3" />
                                      <span>View on Map</span>
                                    </button>
                                  </div>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Date-Wise Vehicle Trip History Modal (Admin & Regular User) */}
      {historyModalVehicle && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-3 sm:p-5 cursor-pointer"
          onClick={() => setHistoryModalVehicle(null)}
        >
          <div
            className="bg-white rounded-3xl max-w-3xl w-full p-5 sm:p-6 shadow-2xl border border-slate-200 relative animate-in fade-in zoom-in-95 duration-200 max-h-[90vh] flex flex-col cursor-default"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-4 border-b border-slate-100">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-slate-900 text-white flex items-center justify-center font-bold shadow-xs">
                  <History className="w-5 h-5 text-white" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-mono font-black text-slate-900 text-base">
                      {historyModalVehicle.registration_no}
                    </h3>
                    <span className="text-[10px] font-bold text-slate-700 bg-slate-100 px-2 py-0.5 rounded-full border border-slate-200">
                      {historyModalVehicle.vehicle_type}
                    </span>
                    <span className="text-[10px] font-bold text-red-700 bg-red-50 px-2.5 py-0.5 rounded-full border border-red-200 font-mono">
                      {vehicleHistoryTrips.length} Total Trips Recorded
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 font-medium mt-0.5">
                    Chronological Date-Wise Journey Logs • View route history, distance, tolls and activate trip
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setHistoryModalVehicle(null)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="flex-1 overflow-y-auto py-4 space-y-4">
              {loadingHistory ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2">
                  <RefreshCw className="w-6 h-6 text-slate-400 animate-spin" />
                  <p className="text-xs text-slate-500 font-medium">Loading vehicle trip records...</p>
                </div>
              ) : vehicleHistoryTrips.length === 0 ? (
                <div className="py-12 flex flex-col items-center justify-center text-center">
                  <div className="w-12 h-12 rounded-2xl bg-slate-100 flex items-center justify-center mb-2 text-slate-400">
                    <History className="w-6 h-6" />
                  </div>
                  <h4 className="font-bold text-slate-800 text-sm">No Recorded Trips Yet</h4>
                  <p className="text-xs text-slate-500 max-w-sm mt-1">
                    This vehicle does not have any recorded trips yet.
                  </p>
                </div>
              ) : (
                Object.entries(modalTripsByDate).map(([dateStr, dateTrips]) => (
                  <div key={dateStr} className="space-y-2.5">
                    {/* Date Header Pill */}
                    <div className="flex items-center gap-2 text-xs font-black text-slate-800 bg-slate-50 px-3 py-1.5 rounded-xl border border-slate-200">
                      <Calendar className="w-3.5 h-3.5 text-[#E60012]" />
                      <span>{dateStr}</span>
                      <span className="text-[10px] font-mono text-slate-500 font-bold bg-white px-2 py-0.5 rounded-md border border-slate-200 ml-auto">
                        {dateTrips.length} {dateTrips.length === 1 ? 'Trip' : 'Trips'}
                      </span>
                    </div>

                    {dateTrips.map((trip: any, idx: number) => {
                      const isActive = trip.is_active === 1 || trip.is_active === true;
                      return (
                        <div
                          key={trip.id || idx}
                          className={`p-4 rounded-2xl border transition-all ${isActive
                              ? 'bg-emerald-50/40 border-emerald-300 shadow-xs'
                              : 'bg-white border-slate-200 hover:border-slate-300'
                            }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 mb-2 pb-2 border-b border-slate-100">
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-xs text-slate-900">
                                {trip.route_name || `Trip #${vehicleHistoryTrips.length - idx}`}
                              </span>
                                <span className="text-[10px] font-bold bg-slate-100 text-slate-600 px-2.5 py-0.5 rounded-full border border-slate-200">
                                  Completed
                                </span>
                            </div>

                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleViewHistoricalTripOnMap(trip, historyModalVehicle.id)}
                                className="px-3 py-1 rounded-xl bg-[#E60012] hover:bg-[#CC0010] text-white font-extrabold text-xs flex items-center gap-1.5 transition shadow-2xs cursor-pointer"
                                title="View trip route on map"
                              >
                                <MapPin className="w-3.5 h-3.5" />
                                <span>View on Map</span>
                              </button>
                            </div>
                          </div>

                          <p className="text-xs text-slate-600 font-medium mb-3">
                            {trip.start_location_name && !trip.start_location_name.toLowerCase().startsWith('point #') && !trip.end_location_name?.toLowerCase().startsWith('point #') ? (
                              <>
                                <span className="font-bold text-slate-800">
                                  {trip.start_location_name} → {trip.end_location_name}
                                </span>
                                <span className="text-slate-300 mx-2">•</span>
                              </>
                            ) : null}
                            <span className="font-mono text-slate-500">
                              Timing: {trip.start_trip_time || '08:00 AM'} - {trip.end_trip_time || '06:00 PM'}
                            </span>
                          </p>

                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                            <div className="bg-slate-50 p-2 rounded-xl border border-slate-100">
                              <span className="text-[9px] text-slate-400 block uppercase font-bold">Total Distance</span>
                              <span className="font-mono font-black text-slate-900">{trip.total_distance_km || 0} KM</span>
                            </div>
                            <div className="bg-slate-50 p-2 rounded-xl border border-slate-100">
                              <span className="text-[9px] text-slate-400 block uppercase font-bold">Est. Duration</span>
                              <span className="font-mono font-black text-slate-900">
                                ~{Math.floor((trip.estimated_travel_time_min || 180) / 60)}h {(trip.estimated_travel_time_min || 180) % 60}m
                              </span>
                            </div>
                            <div className="bg-slate-50 p-2 rounded-xl border border-slate-100">
                              <span className="text-[9px] text-slate-400 block uppercase font-bold">FASTag Tolls</span>
                              <span className="font-mono font-black text-slate-900">
                                {trip.total_tolls_amount ? `₹${trip.total_tolls_amount}` : 'Tolls Included'}
                              </span>
                            </div>
                            <div className="bg-slate-50 p-2 rounded-xl border border-slate-100">
                              <span className="text-[9px] text-slate-400 block uppercase font-bold">Stoppages</span>
                              <span className="font-mono font-black text-slate-900">{(() => {
                                if (trip.stoppages_count && Number(trip.stoppages_count) > 0) return trip.stoppages_count;
                                if (trip.waypoints_json) {
                                  try {
                                    const wp = typeof trip.waypoints_json === 'string' ? JSON.parse(trip.waypoints_json) : trip.waypoints_json;
                                    if (Array.isArray(wp) && wp.length > 0) return wp.length;
                                  } catch (_) {}
                                }
                                return 0;
                              })()} Stops</span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
