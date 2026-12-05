import { captureFrontendError, trackEvent } from '../lib/posthog';

const API_BASE = (
  import.meta.env.VITE_API_URL 
    ? String(import.meta.env.VITE_API_URL).replace(/\/$/, '') 
    : (import.meta.env.PROD ? 'https://gpstrackx.onrender.com' : '')
) + '/api';

export function getAuthToken(): string | null {
  return localStorage.getItem('gpstrackx_token');
}

export function setAuthToken(token: string) {
  localStorage.setItem('gpstrackx_token', token);
}

export function removeAuthToken() {
  localStorage.removeItem('gpstrackx_token');
  invalidateApiCache();
}

// Lightweight in-memory GET cache & in-flight deduplication for fast tab switching
const CACHEABLE_LIST_PREFIXES = ['/vehicles', '/users', '/dashboard/stats', '/routes/saved-corridors', '/settings', '/trips/all'];
const CACHE_TTL_MS = 20000;
const apiGetCache = new Map<string, { data: any; expiresAt: number }>();
const inFlightGets = new Map<string, Promise<any>>();

export function invalidateApiCache() {
  apiGetCache.clear();
}

function isCacheableGet(endpoint: string, method?: string): boolean {
  if (method && method.toUpperCase() !== 'GET') return false;
  return CACHEABLE_LIST_PREFIXES.some((prefix) => endpoint === prefix || endpoint.startsWith(`${prefix}?`));
}

export interface ApiRequestOptions extends RequestInit {
  timeoutMs?: number;
  bypassCache?: boolean;
}

export async function apiRequest<T = any>(endpoint: string, options: ApiRequestOptions = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const canCache = isCacheableGet(endpoint, method);

  // Invalidate cached lists whenever any mutating request completes (except auth/estimate probes)
  const isMutation = method !== 'GET' && !endpoint.startsWith('/auth/') && !endpoint.startsWith('/fastag/estimate');

  if (canCache && !options.bypassCache) {
    const cached = apiGetCache.get(endpoint);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data as T;
    }
    const existingFlight = inFlightGets.get(endpoint);
    if (existingFlight) {
      return existingFlight as Promise<T>;
    }
  }

  const token = getAuthToken();
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers || {})
  };

  // Generous timeout protection: 5 minutes for bulk imports, 60s for other operations
  const defaultTimeout = endpoint.includes('/fleet/import-excel') ? 300000 : 60000;
  const timeoutMs = options.timeoutMs ?? defaultTimeout;

  let controller: AbortController | null = null;
  let signal = options.signal;
  let timeoutId: any = null;

  if (!signal && timeoutMs > 0) {
    controller = new AbortController();
    signal = controller.signal;
    timeoutId = setTimeout(() => {
      try {
        controller?.abort(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)} seconds. Please try again.`));
      } catch (_) {
        controller?.abort();
      }
    }, timeoutMs);
  }

  const execPromise = (async () => {
    try {
      const response = await fetch(`${API_BASE}${endpoint}`, {
        ...options,
        headers,
        signal
      });

      if (response.status === 401) {
        removeAuthToken();
        localStorage.removeItem('gpstrackx_user');
        window.dispatchEvent(new Event('gpstrackx_unauthorized'));
        throw new Error('Unauthorized');
      }

      const data = await response.json().catch(() => null);

      if (!response.ok) {
        const errMsg = data?.error || `Request failed with status ${response.status}`;
        const err = new Error(errMsg) as Error & { __reported?: boolean };
        err.__reported = true;
        trackEvent('api_request_failed', {
          endpoint,
          method,
          status: response.status,
          error_message: errMsg,
        });
        if (response.status >= 500) {
          captureFrontendError(err, { endpoint, method, status: response.status });
        }
        throw err;
      }

      if (isMutation) {
        invalidateApiCache();
      }
      if (canCache) {
        apiGetCache.set(endpoint, { data, expiresAt: Date.now() + CACHE_TTL_MS });
      }

      return data;
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        const reason = (signal as any)?.reason;
        const msg = reason?.message || (typeof reason === 'string' ? reason : null);
        const timeoutErr = new Error(msg || 'Request timed out. Please check your internet connection and try again.');
        trackEvent('api_request_timeout', { endpoint, method, timeout_ms: timeoutMs });
        captureFrontendError(timeoutErr, { endpoint, method, timeout_ms: timeoutMs });
        throw timeoutErr;
      }
      if (!err?.__reported && err?.message !== 'Unauthorized') {
        captureFrontendError(err, { endpoint, method, type: 'network_error' });
      }
      throw err;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (canCache) inFlightGets.delete(endpoint);
    }
  })();

  if (canCache && !options.bypassCache) {
    inFlightGets.set(endpoint, execPromise);
  }

  return execPromise;
}

export const api = {
  // Auth
  register: (data: { name: string; email?: string; password: string; confirmPassword?: string; phone: string; company_name?: string; otp?: string; role?: string }) =>
    apiRequest<{ message: string; token: string; user: any }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  login: (identifierOrEmail: string, password: string) => 
    apiRequest<{ token: string; user: any }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: identifierOrEmail, password })
    }),
  sendOtp: (phone: string) =>
    apiRequest<{ success: boolean; message: string; debugOtp?: string }>('/auth/send-otp', {
      method: 'POST',
      body: JSON.stringify({ phone })
    }),
  verifyOtp: (phone: string, otp: string) =>
    apiRequest<{ success: boolean; message: string }>('/auth/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ phone, otp })
    }),
  loginWithOtp: (phone: string, otp: string) =>
    apiRequest<{ token: string; user: any }>('/auth/login-otp', {
      method: 'POST',
      body: JSON.stringify({ phone, otp })
    }),
  getMe: () => apiRequest<{ user: any }>('/auth/me'),
  updateProfile: (data: { name: string; phone?: string }) => 
    apiRequest<{ message: string; user: any }>('/auth/profile', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  changePassword: (data: { currentPassword: string; newPassword: string }) => 
    apiRequest<{ message: string }>('/auth/change-password', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  getDemoUsers: () => apiRequest<any[]>('/auth/demo-users'),

  // Dashboard
  getStats: () => apiRequest<{ stats: any; recentVehicles: any[] }>('/dashboard/stats'),

  // Vehicles
  getVehicles: (params: { search?: string; type?: string; status?: string; userId?: string; lite?: boolean } = {}) => {
    const query = new URLSearchParams();
    if (params.search) query.set('search', params.search);
    if (params.type) query.set('type', params.type);
    if (params.status) query.set('status', params.status);
    if (params.userId) query.set('userId', params.userId);
    if (params.lite) query.set('lite', '1');
    return apiRequest<any[]>(`/vehicles?${query.toString()}`);
  },
  invalidateCache: invalidateApiCache,
  getVehicle: (id: number | string) => apiRequest<any>(`/vehicles/${id}`),
  createVehicle: (data: any) => apiRequest('/vehicles', { method: 'POST', body: JSON.stringify(data) }),
  updateVehicle: (id: number | string, data: any) => apiRequest(`/vehicles/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  updateVehicleStatus: (id: number | string, status: string) =>
    apiRequest<{ success: boolean; status: string }>(`/vehicles/${id}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status })
    }),
  deleteVehicle: (id: number | string) => apiRequest(`/vehicles/${id}`, { method: 'DELETE' }),
  bulkDeleteVehicles: (ids: (number | string)[]) =>
    apiRequest<{ message: string }>('/vehicles/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ ids })
    }),

  // Users
  getUsers: (params: { search?: string; status?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.search) query.set('search', params.search);
    if (params.status) query.set('status', params.status);
    return apiRequest<any[]>(`/users?${query.toString()}`);
  },
  createUser: (data: any) => apiRequest('/users', { method: 'POST', body: JSON.stringify(data) }),
  updateUser: (id: number | string, data: any) => apiRequest(`/users/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteUser: (id: number | string) => apiRequest(`/users/${id}`, { method: 'DELETE' }),
  toggleUserFastagTab: (id: number | string, show_fastag_tab: boolean) =>
    apiRequest<{ id: number; show_fastag_tab: number }>(`/users/${id}/fastag-tab`, {
      method: 'PATCH',
      body: JSON.stringify({ show_fastag_tab })
    }),
  bulkDeleteUsers: (ids: (number | string)[]) =>
    apiRequest<{ message: string }>('/users/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ ids })
    }),
  importFleetExcel: (data: {
    customerName?: string;
    customerMobile?: string;
    truckNumber?: string;
    truckOwnerName?: string;
    transactions?: any[];
    items?: Array<{
      customerName: string;
      customerMobile: string;
      truckNumber: string;
      truckOwnerName?: string;
      transactions: any[];
    }>;
  }) => apiRequest<{
    success: boolean;
    batch?: boolean;
    filesCount?: number;
    successCount?: number;
    errorCount?: number;
    vehiclesCreated?: number;
    vehicles?: string[];
    totalTransactions?: number;
    user?: any;
    vehicle?: any;
    transactionsCount?: number;
    message: string;
    errors?: string[];
  }>('/fleet/import-excel', {
    method: 'POST',
    body: JSON.stringify(data),
    timeoutMs: 300000 // 5 minutes generous timeout for large/batch imports
  }),

  // Routes
  calculateRoutes: (data: { origin: any; destination: any; waypoints?: any[]; manualTolls?: any[] }) =>
    apiRequest<{ routes: any[]; meta: any }>('/routes/calculate', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  saveRoute: (data: any) => apiRequest('/routes', { method: 'POST', body: JSON.stringify(data) }),
  batchImportTrips: (data: any) =>
    apiRequest<{
      success: boolean;
      totalRows: number;
      createdCount: number;
      restrictedCount: number;
      vehiclesCount?: number;
      vehicles?: string[];
      createdTrips: any[];
      restrictedTrips: any[];
      message: string;
      error?: string;
    }>('/routes/batch-import-trips', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  saveCorridor: (data: any) => apiRequest('/routes/save-corridor', { method: 'POST', body: JSON.stringify(data) }),
  updateQuickRoute: (vehicleId: number | string, data: any) =>
    apiRequest(`/vehicles/${vehicleId}/quick-route`, { method: 'PUT', body: JSON.stringify(data) }),
  updateRoute: (id: number | string, data: any) =>
    apiRequest<any>(`/routes/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteRoute: (id: number | string) => apiRequest(`/routes/${id}`, { method: 'DELETE' }),
  getSavedCorridors: () => apiRequest<any[]>('/routes/saved-corridors'),
  deleteSavedCorridor: (routeName: string, id?: number | string) => {
    const query = new URLSearchParams();
    if (routeName) query.set('route_name', routeName);
    if (id !== undefined && id !== null && id !== '') query.set('id', String(id));
    return apiRequest(`/routes/saved-corridors?${query.toString()}`, { method: 'DELETE' });
  },
  getAllTrips: () => apiRequest<any[]>('/trips/all'),

  // Settings
  getSettings: () => apiRequest<Record<string, string>>('/settings'),
  updateSettings: (data: any) => apiRequest('/settings', { method: 'POST', body: JSON.stringify(data) }),

  // FASTag Tolls & Billing Invoices
  getFastagTransactions: (params: { vehicle_id?: string; search?: string; date?: string; start_date?: string; end_date?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.vehicle_id) query.set('vehicle_id', params.vehicle_id);
    if (params.search) query.set('search', params.search);
    if (params.date) query.set('date', params.date);
    if (params.start_date) query.set('start_date', params.start_date);
    if (params.end_date) query.set('end_date', params.end_date);
    return apiRequest<{ transactions: any[]; stats: any }>(`/fastag/transactions?${query.toString()}`);
  },
  getFastagTransaction: (id: number | string) => apiRequest<any>(`/fastag/transactions/${id}`),
  createFastagTransaction: (data: any) => apiRequest<{ message: string; transaction: any }>('/fastag/transactions', { method: 'POST', body: JSON.stringify(data) }),
  deleteFastagTransaction: (id: number | string) => apiRequest(`/fastag/transactions/${id}`, { method: 'DELETE' }),
  estimateFastagToll: (data: { lat: number; lng: number; plaza_name?: string }) => apiRequest<any>('/fastag/estimate', { method: 'POST', body: JSON.stringify(data) }),

  // Global Search across all entities
  search: (q: string) => apiRequest<{
    query: string;
    vehicles: any[];
    routes: any[];
    users: any[];
    pages: any[];
    total: number;
  }>(`/search?q=${encodeURIComponent(q)}`),

  // User Login History & Database Audit (Supabase Cloud Sync)
  getLoginHistory: (params: { status?: string; search?: string; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.status) query.set('status', params.status);
    if (params.search) query.set('search', params.search);
    if (params.limit) query.set('limit', String(params.limit));
    return apiRequest<{
      stats: { totalLogins: number; successfulLogins: number; failedLogins: number; activeUsers: number };
      logins: any[];
    }>(`/auth/logins?${query.toString()}`);
  },

  // Vehicle & Route Corridor Allocations Flow
  getAllocationsFlow: (params: { status?: string; search?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.status) query.set('status', params.status);
    if (params.search) query.set('search', params.search);
    return apiRequest<any[]>(`/allocations?${query.toString()}`);
  },
  getMyAllocation: () => apiRequest<{ allocated: boolean; allocation?: any; message?: string }>('/allocations/my'),

  // Vehicle Multi-Trip Management
  getVehicleTrips: (vehicleId: number | string) => apiRequest<any[]>(`/vehicles/${vehicleId}/trips`),
  activateVehicleTrip: (routeId: number | string) => apiRequest<{ success: boolean; message: string }>(`/routes/${routeId}/activate`, { method: 'PUT' }),
  updateRouteOperationalStatus: (routeId: number | string, operational_status: string) =>
    apiRequest<{ success: boolean; operational_status: string }>(`/routes/${routeId}/operational-status`, {
      method: 'PUT',
      body: JSON.stringify({ operational_status })
    }),
  addVehicleTrip: (vehicleId: number | string, data: any) =>
    apiRequest<any>('/routes', {
      method: 'POST',
      body: JSON.stringify({ ...data, vehicle_id: vehicleId })
    }),

  // Hardware GPS & IMEI Registration
  getHardwareDevices: () => apiRequest<any[]>('/hardware-gps/devices'),
  registerHardwareDevice: (data: { imei: string; deviceModel: string }) =>
    apiRequest<{ success: boolean; message: string; device: any }>('/hardware-gps/register', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  deleteHardwareDevice: (imei: string) =>
    apiRequest<{ success: boolean; message: string }>(`/hardware-gps/devices/${imei}`, {
      method: 'DELETE'
    }),
  regenerateHardwareCode: (imei: string) =>
    apiRequest<{ success: boolean; message: string; device: any }>('/hardware-gps/regenerate-code', {
      method: 'POST',
      body: JSON.stringify({ imei })
    }),
  linkHardwareDevice: (data: { vehicleName: string; vehicleNumber: string; imeiNumber: string; deviceCode: string }) =>
    apiRequest<{ success: boolean; message: string; vehicleId: number; device: any }>('/hardware-gps/link-device', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  getHardwareDeviceLive: (imei: string) =>
    apiRequest<{ device: any; trail: any[] }>(`/hardware-gps/device/${imei}/live`),
  simulateHardwareTelemetry: (data: { imei: string; latitude: number; longitude: number; speed?: number; heading?: number; ignition?: number }) =>
    apiRequest<{ success: boolean; message: string; device: any }>('/hardware-gps/simulate-telemetry', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  getHardwareServerInfo: () =>
    apiRequest<{ tcpPort: number; addresses: any[]; preferredLocalIp: string; protocols: any[] }>('/hardware-gps/server-info')
};

