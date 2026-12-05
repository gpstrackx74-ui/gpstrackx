require('dotenv').config();
const { Pool } = require('pg');

let pool = null;
let isConnected = false;

const connectionString = process.env.DATABASE_URL ||
  'postgresql://postgres.ydvicefnlyoeedisaruz:UTuzXysEehCGFWUi@aws-0-ap-northeast-2.pooler.supabase.com:6543/postgres';

if (connectionString) {
  pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });

  pool.query('SELECT NOW() as current_time, current_database() as db')
    .then(res => {
      isConnected = true;
      console.log('>>> [Supabase] Connected to live Cloud Database successfully:', res.rows[0].db, 'at', res.rows[0].current_time);
    })
    .catch(err => {
      console.error('>>> [Supabase] Connection warning:', err.message);
    });
} else {
  console.log('>>> [Supabase] No DATABASE_URL configured. Running on local storage.');
}

const supabaseService = {
  get isConnected() {
    return isConnected;
  },

  async query(text, params) {
    if (!pool) return null;
    try {
      return await pool.query(text, params);
    } catch (err) {
      console.error('[Supabase Query Error]:', err.message);
      return null;
    }
  },

  // Ensure user columns exist in Supabase
  async ensureUsersColumns() {
    if (!pool) return;
    try {
      await pool.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS show_fastag_tab INTEGER DEFAULT 1;
      `);
    } catch (e) { }
  },

  // Sync new/updated user to Supabase (updates in-place by old/new email or matching id without ID collisions)
  async syncUser(user) {
    if (!pool || !user || !user.email) return;
    try {
      await this.ensureUsersColumns();
      const cleanEmail = String(user.email).trim().toLowerCase();
      const prevEmail = user.previousEmail ? String(user.previousEmail).trim().toLowerCase() : null;
      const phoneVal = user.phone !== undefined && user.phone !== null && String(user.phone).trim() !== '' ? String(user.phone).trim() : null;
      const showFastagVal = (user.show_fastag_tab !== undefined && user.show_fastag_tab !== null)
        ? (user.show_fastag_tab === true || Number(user.show_fastag_tab) === 1 ? 1 : 0)
        : null;

      let existingRow = null;
      if (prevEmail && prevEmail !== cleanEmail) {
        const prevRes = await pool.query('SELECT id FROM users WHERE LOWER(TRIM(email)) = $1 LIMIT 1', [prevEmail]);
        if (prevRes.rows.length > 0) existingRow = prevRes.rows[0];
      }
      if (!existingRow) {
        const curRes = await pool.query('SELECT id FROM users WHERE LOWER(TRIM(email)) = $1 LIMIT 1', [cleanEmail]);
        if (curRes.rows.length > 0) existingRow = curRes.rows[0];
      }

      if (existingRow) {
        const upd = await pool.query(`
          UPDATE users SET
            name = $1,
            email = $2,
            password = COALESCE($3, password),
            phone = $4,
            role = $5,
            status = $6,
            company_name = COALESCE($7, company_name),
            show_fastag_tab = COALESCE($8, show_fastag_tab)
          WHERE id = $9
          RETURNING id
        `, [
          user.name,
          cleanEmail,
          user.password || null,
          phoneVal,
          user.role || 'user',
          user.status || 'active',
          user.company_name || null,
          showFastagVal,
          existingRow.id
        ]);
        console.log(`[Supabase] Updated user: ${cleanEmail} (ID: ${upd.rows[0]?.id})`);
        return upd.rows[0]?.id;
      }

      const res = await pool.query(`
        INSERT INTO users (name, email, password, phone, role, status, avatar_color, company_name, show_fastag_tab)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (email) DO UPDATE SET
          name = EXCLUDED.name,
          password = COALESCE(EXCLUDED.password, users.password),
          phone = EXCLUDED.phone,
          role = EXCLUDED.role,
          status = EXCLUDED.status,
          company_name = COALESCE(EXCLUDED.company_name, users.company_name),
          show_fastag_tab = COALESCE(EXCLUDED.show_fastag_tab, users.show_fastag_tab)
        RETURNING id
      `, [
        user.name,
        cleanEmail,
        user.password,
        phoneVal,
        user.role || 'user',
        user.status || 'active',
        user.avatar_color || '#E60012',
        user.company_name || null,
        showFastagVal !== null ? showFastagVal : 1
      ]);

      try {
        await pool.query("SELECT setval(pg_get_serial_sequence('users', 'id'), COALESCE(max(id), 1)) FROM users;");
      } catch (e) { }

      console.log(`[Supabase] Synced new user: ${cleanEmail} (ID: ${res.rows[0]?.id})`);
      return res.rows[0]?.id;
    } catch (err) {
      console.error('[Supabase syncUser Error]:', err.message);
    }
  },

  // Delete user from Supabase and delete any vehicles assigned to them
  async deleteUser(userId) {
    if (!pool) return;
    try {
      // Find all vehicles assigned to this user in Supabase and permanently delete them
      try {
        const vehRes = await pool.query('SELECT id FROM vehicles WHERE assigned_user_id = $1', [userId]);
        for (const row of vehRes.rows) {
          await this.deleteVehicle(row.id);
        }
      } catch (vehErr) {
        console.error('[Supabase deleteUser Vehicles Warning]:', vehErr.message);
      }

      await pool.query('DELETE FROM user_logins WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM vehicle_allocations WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM users WHERE id = $1', [userId]);
      console.log(`[Supabase] Permanently deleted user ID: ${userId} and associated vehicles`);
    } catch (err) {
      console.error('[Supabase deleteUser Error]:', err.message);
    }
  },

  // Sync new/updated vehicle to Supabase
  async syncVehicle(v, localDb) {
    if (!pool) return;
    try {
      // 1. Resolve assigned user in Supabase by email or phone to prevent foreign key errors
      let supabaseUserId = null;
      if (v.assigned_user_id) {
        let userEmail = null;
        let userPhone = null;
        let fullUser = null;
        if (localDb) {
          try {
            fullUser = localDb.prepare('SELECT * FROM users WHERE id = ?').get(v.assigned_user_id);
            if (fullUser) { userEmail = fullUser.email; userPhone = fullUser.phone; }
          } catch (e) { }
        }
        if (userEmail || userPhone) {
          const uRes = await pool.query('SELECT id FROM users WHERE email = $1 OR (phone IS NOT NULL AND phone = $2)', [userEmail, userPhone]);
          if (uRes.rows.length > 0) {
            supabaseUserId = uRes.rows[0].id;
          } else if (fullUser) {
            supabaseUserId = await this.syncUser(fullUser);
          }
        } else {
          // Check if id exists directly in Supabase
          const directU = await pool.query('SELECT id FROM users WHERE id = $1', [v.assigned_user_id]);
          if (directU.rows.length > 0) {
            supabaseUserId = directU.rows[0].id;
          } else if (fullUser) {
            supabaseUserId = await this.syncUser(fullUser);
          }
        }
      }

      // Fallback: If supabaseUserId is still not resolved, but vehicle has owner_name, match user by name or company_name
      if (!supabaseUserId && v.owner_name) {
        const ownerRes = await pool.query('SELECT id FROM users WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) OR LOWER(TRIM(company_name)) = LOWER(TRIM($1))', [v.owner_name]);
        if (ownerRes.rows.length > 0) {
          supabaseUserId = ownerRes.rows[0].id;
        }
      }

      const cleanReg = String(v.registration_no || '').replace(/[\s-]/g, '').toUpperCase().trim();
      const prevCleanReg = v.previousRegistrationNo ? String(v.previousRegistrationNo).replace(/[\s-]/g, '').toUpperCase().trim() : null;

      // 2. Match existing vehicle in Supabase cleanly without colliding on unrelated local IDs
      let existingVehId = null;
      const lookupReg = prevCleanReg || cleanReg;
      if (lookupReg) {
        const vMatch = supabaseUserId
          ? await pool.query(
              "SELECT id FROM vehicles WHERE UPPER(REPLACE(REPLACE(TRIM(registration_no), '-', ''), ' ', '')) = $1 AND assigned_user_id = $2 ORDER BY id DESC LIMIT 1",
              [lookupReg, supabaseUserId]
            )
          : await pool.query(
              "SELECT id FROM vehicles WHERE UPPER(REPLACE(REPLACE(TRIM(registration_no), '-', ''), ' ', '')) = $1 AND assigned_user_id IS NULL ORDER BY id DESC LIMIT 1",
              [lookupReg]
            );
        if (vMatch.rows.length > 0) {
          existingVehId = vMatch.rows[0].id;
        }
      }
      if (!existingVehId && v.id && cleanReg) {
        const idCheck = await pool.query(
          "SELECT id FROM vehicles WHERE id = $1 AND UPPER(REPLACE(REPLACE(TRIM(registration_no), '-', ''), ' ', '')) = $2 LIMIT 1",
          [v.id, lookupReg || cleanReg]
        );
        if (idCheck.rows.length > 0) {
          existingVehId = idCheck.rows[0].id;
        }
      }

      if (existingVehId) {
        const upd = await pool.query(`
          UPDATE vehicles SET
            registration_no = $1,
            name_model = $2,
            vehicle_type = $3,
            device_id = COALESCE($4, device_id),
            imei_number = $5,
            chassis_number = COALESCE($6, chassis_number),
            fuel_type = COALESCE($7, fuel_type),
            assigned_user_id = COALESCE($8, assigned_user_id),
            status = $9,
            current_speed = $10,
            max_speed_limit = $11,
            current_lat = $12,
            current_lng = $13,
            odometer_km = $14,
            axle_type = $15,
            owner_name = COALESCE($16, owner_name),
            total_toll_fee = GREATEST($17, total_toll_fee),
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $18
          RETURNING id
        `, [
          v.registration_no,
          v.name_model,
          v.vehicle_type || 'Commercial Truck (HCV / 3-Axle Truck)',
          v.device_id || null,
          v.imei_number || null,
          v.chassis_number || null,
          v.fuel_type || 'Diesel',
          supabaseUserId,
          v.status || 'stop',
          v.current_speed || 0,
          v.max_speed_limit || 80,
          v.current_lat || 23.0125,
          v.current_lng || 79.0841,
          v.odometer_km || 0,
          v.axle_type || '3-Axle Rigid',
          v.owner_name || null,
          v.total_toll_fee || 0,
          existingVehId
        ]);
        console.log(`[Supabase Log] Updated vehicle: ${v.registration_no} (Supabase ID: ${upd.rows[0]?.id}, Assigned User ID: ${supabaseUserId})`);
        return upd.rows[0]?.id;
      }

      // Advance sequence before inserting new vehicle so SERIAL id never collides with manually seeded IDs
      try {
        await pool.query("SELECT setval(pg_get_serial_sequence('vehicles', 'id'), COALESCE(max(id), 1)) FROM vehicles;");
      } catch (e) { }

      const res = await pool.query(`
        INSERT INTO vehicles (
          registration_no, name_model, vehicle_type, device_id, imei_number, chassis_number,
          fuel_type, assigned_user_id, status, current_speed, max_speed_limit, current_lat, current_lng,
          odometer_km, axle_type, owner_name, total_toll_fee
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        RETURNING id
      `, [
        v.registration_no,
        v.name_model,
        v.vehicle_type || 'Commercial Truck (HCV / 3-Axle Truck)',
        v.device_id || null,
        v.imei_number || null,
        v.chassis_number || null,
        v.fuel_type || 'Diesel',
        supabaseUserId,
        v.status || 'stop',
        v.current_speed || 0,
        v.max_speed_limit || 80,
        v.current_lat || 23.0125,
        v.current_lng || 79.0841,
        v.odometer_km || 0,
        v.axle_type || '3-Axle Rigid',
        v.owner_name || null,
        v.total_toll_fee || 0
      ]);
      console.log(`[Supabase Log] Synced new vehicle: ${v.registration_no} (Supabase ID: ${res.rows[0]?.id}, Assigned User ID: ${supabaseUserId})`);
      return res.rows[0]?.id;
    } catch (err) {
      console.error('[Supabase syncVehicle Error]:', err.message);
    }
  },

  // Delete vehicle from Supabase
  async deleteVehicle(vehicleId) {
    if (!pool) return;
    try {
      await pool.query('DELETE FROM fastag_transactions WHERE vehicle_id = $1', [vehicleId]);
      await pool.query('DELETE FROM routes WHERE vehicle_id = $1', [vehicleId]);
      await pool.query('DELETE FROM vehicle_allocations WHERE vehicle_id = $1', [vehicleId]);
      await pool.query('DELETE FROM vehicles WHERE id = $1', [vehicleId]);
      console.log(`[Supabase] Permanently deleted vehicle ID: ${vehicleId}`);
    } catch (err) {
      console.error('[Supabase deleteVehicle Error]:', err.message);
    }
  },

  // Ensure route columns exist in Supabase
  async ensureRoutesColumns() {
    if (!pool) return;
    try {
      await pool.query(`
        ALTER TABLE routes ADD COLUMN IF NOT EXISTS end_trip_date VARCHAR(50);
        ALTER TABLE routes ADD COLUMN IF NOT EXISTS operational_status VARCHAR(50) DEFAULT 'stop';
        ALTER TABLE routes ADD COLUMN IF NOT EXISTS total_toll_fee NUMERIC DEFAULT 0;
        ALTER TABLE routes ADD COLUMN IF NOT EXISTS stoppages_count INTEGER DEFAULT 0;
        ALTER TABLE routes ADD COLUMN IF NOT EXISTS toll_gates_count INTEGER DEFAULT 0;
        ALTER TABLE routes ADD COLUMN IF NOT EXISTS vehicle_registration_no VARCHAR(100);
      `);
    } catch (e) { }
  },

  // Sync route and allocated highway corridor to Supabase
  async syncRoute(r) {
    if (!pool) return;
    try {
      await this.ensureRoutesColumns();

      // Resolve cloud vehicle id using vehicle_registration_no to guarantee foreign key integrity
      let cloudVehicleId = r.vehicle_id;
      if (r.vehicle_registration_no) {
        try {
          const vCheck = await pool.query(
            'SELECT id FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM($1)) LIMIT 1',
            [r.vehicle_registration_no]
          );
          if (vCheck.rows && vCheck.rows.length > 0) {
            cloudVehicleId = vCheck.rows[0].id;
          }
        } catch (e) { }
      }

      // Check if cloudVehicleId actually exists in cloud vehicles table to prevent foreign key errors
      if (cloudVehicleId) {
        try {
          const vExists = await pool.query('SELECT id FROM vehicles WHERE id = $1', [cloudVehicleId]);
          if (!vExists.rows || vExists.rows.length === 0) {
            cloudVehicleId = null;
          }
        } catch (e) {
          cloudVehicleId = null;
        }
      }

      await pool.query(`
        INSERT INTO routes (
          id, vehicle_id, route_name, start_location_name, start_address, start_lat, start_lng,
          end_location_name, end_address, end_lat, end_lng, total_distance_km, estimated_travel_time_min,
          overview_polyline, route_color, waypoints_json, toll_gates_json, alternative_routes_json,
          trip_date, start_trip_time, end_trip_time, is_active, end_trip_date,
          total_toll_fee, stoppages_count, toll_gates_count, vehicle_registration_no, operational_status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28)
        ON CONFLICT (id) DO UPDATE SET
          route_name = EXCLUDED.route_name,
          vehicle_id = EXCLUDED.vehicle_id,
          start_location_name = EXCLUDED.start_location_name,
          start_address = EXCLUDED.start_address,
          start_lat = EXCLUDED.start_lat,
          start_lng = EXCLUDED.start_lng,
          end_location_name = EXCLUDED.end_location_name,
          end_address = EXCLUDED.end_address,
          end_lat = EXCLUDED.end_lat,
          end_lng = EXCLUDED.end_lng,
          total_distance_km = EXCLUDED.total_distance_km,
          estimated_travel_time_min = EXCLUDED.estimated_travel_time_min,
          overview_polyline = EXCLUDED.overview_polyline,
          route_color = EXCLUDED.route_color,
          waypoints_json = EXCLUDED.waypoints_json,
          toll_gates_json = EXCLUDED.toll_gates_json,
          alternative_routes_json = EXCLUDED.alternative_routes_json,
          trip_date = EXCLUDED.trip_date,
          end_trip_date = EXCLUDED.end_trip_date,
          start_trip_time = EXCLUDED.start_trip_time,
          end_trip_time = EXCLUDED.end_trip_time,
          is_active = EXCLUDED.is_active,
          total_toll_fee = EXCLUDED.total_toll_fee,
          stoppages_count = EXCLUDED.stoppages_count,
          toll_gates_count = EXCLUDED.toll_gates_count,
          vehicle_registration_no = EXCLUDED.vehicle_registration_no,
          operational_status = EXCLUDED.operational_status,
          updated_at = CURRENT_TIMESTAMP
      `, [
        r.id, cloudVehicleId || null, r.route_name, r.start_location_name, r.start_address || '', r.start_lat, r.start_lng,
        r.end_location_name, r.end_address || '', r.end_lat, r.end_lng, r.total_distance_km, r.estimated_travel_time_min,
        r.overview_polyline || '', r.route_color || '#E60012', r.waypoints_json || '[]', r.toll_gates_json || '[]',
        r.alternative_routes_json || '[]', r.trip_date || null, r.start_trip_time || null, r.end_trip_time || null,
        r.is_active !== undefined ? r.is_active : 1, r.end_trip_date || null,
        Number(r.total_toll_fee) || 0, Number(r.stoppages_count) || 0, Number(r.toll_gates_count) || 0, r.vehicle_registration_no || null,
        r.operational_status || 'stop'
      ]);

      // Synchronize sequence in PostgreSQL
      try {
        await pool.query("SELECT setval(pg_get_serial_sequence('routes', 'id'), COALESCE(max(id), 1)) FROM routes;");
      } catch (e) { }

      console.log(`[Supabase] Synced route ID ${r.id}: ${r.route_name} (Vehicle: ${r.vehicle_registration_no || cloudVehicleId})`);
    } catch (err) {
      console.error('[Supabase syncRoute Error]:', err.message);
    }
  },

  // Delete route from Supabase
  async deleteRoute(routeId) {
    if (!pool) return;
    try {
      await pool.query('DELETE FROM fastag_transactions WHERE route_id = $1', [routeId]);
      await pool.query('DELETE FROM stoppages WHERE route_id = $1', [routeId]);
      await pool.query('DELETE FROM manual_toll_gates WHERE route_id = $1', [routeId]);
      await pool.query('DELETE FROM routes WHERE id = $1', [routeId]);
      console.log(`[Supabase] Permanently deleted route ID: ${routeId}`);
    } catch (err) {
      console.error('[Supabase deleteRoute Error]:', err.message);
    }
  },

  // Ensure saved_corridors table exists in Supabase
  async ensureCorridorsTable() {
    if (!pool) return;
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS saved_corridors (
          id SERIAL PRIMARY KEY,
          route_name TEXT NOT NULL,
          start_location_name TEXT NOT NULL,
          start_address TEXT,
          start_lat DOUBLE PRECISION NOT NULL,
          start_lng DOUBLE PRECISION NOT NULL,
          end_location_name TEXT NOT NULL,
          end_address TEXT,
          end_lat DOUBLE PRECISION NOT NULL,
          end_lng DOUBLE PRECISION NOT NULL,
          total_distance_km DOUBLE PRECISION DEFAULT 0,
          estimated_travel_time_min INTEGER DEFAULT 0,
          overview_polyline TEXT,
          waypoints_json TEXT DEFAULT '[]',
          toll_gates_json TEXT DEFAULT '[]',
          alternative_routes_json TEXT DEFAULT '[]',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `);
    } catch (e) {
      console.error('[Supabase ensureCorridorsTable Warning]:', e.message);
    }
  },

  // Sync saved corridor permanently to Supabase
  async syncCorridor(c) {
    if (!pool || !c) return;
    try {
      await this.ensureCorridorsTable();
      await this.ensureRoutesColumns();
      const wp = typeof c.waypoints_json === 'string' ? c.waypoints_json : JSON.stringify(c.waypoints_json || c.waypoints || []);
      const tg = typeof c.toll_gates_json === 'string' ? c.toll_gates_json : JSON.stringify(c.toll_gates_json || c.toll_gates || []);
      const poly = typeof c.overview_polyline === 'string' ? c.overview_polyline : JSON.stringify(c.overview_polyline || []);

      const existing = await pool.query('SELECT id FROM saved_corridors WHERE LOWER(TRIM(route_name)) = LOWER(TRIM($1))', [c.route_name.trim()]);
      if (existing && existing.rows.length > 0) {
        await pool.query(`
          UPDATE saved_corridors SET
            start_location_name = $1, start_address = $2, start_lat = $3, start_lng = $4,
            end_location_name = $5, end_address = $6, end_lat = $7, end_lng = $8,
            total_distance_km = $9, estimated_travel_time_min = $10,
            overview_polyline = $11, waypoints_json = $12, toll_gates_json = $13,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $14
        `, [
          c.start_location_name, c.start_address || '', c.start_lat, c.start_lng,
          c.end_location_name, c.end_address || '', c.end_lat, c.end_lng,
          c.total_distance_km || 0, c.estimated_travel_time_min || 0,
          poly, wp, tg, existing.rows[0].id
        ]);
      } else {
        await pool.query(`
          INSERT INTO saved_corridors (
            route_name, start_location_name, start_address, start_lat, start_lng,
            end_location_name, end_address, end_lat, end_lng,
            total_distance_km, estimated_travel_time_min,
            overview_polyline, waypoints_json, toll_gates_json
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        `, [
          c.route_name.trim(), c.start_location_name, c.start_address || '', c.start_lat, c.start_lng,
          c.end_location_name, c.end_address || '', c.end_lat, c.end_lng,
          c.total_distance_km || 0, c.estimated_travel_time_min || 0,
          poly, wp, tg
        ]);
      }
      console.log(`[Supabase] Synced saved corridor permanently: ${c.route_name}`);
    } catch (err) {
      console.error('[Supabase syncCorridor Error]:', err.message);
    }
  },

  async ensureHiddenCorridorsTable() {
    if (!pool) return;
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS hidden_saved_corridors (
          route_name_key TEXT PRIMARY KEY,
          deleted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
    } catch (_) {}
  },

  async deleteCorridor(routeName) {
    if (!pool || !routeName) return;
    const cleanKey = String(routeName).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!cleanKey) return;
    try {
      await this.ensureCorridorsTable();
      await this.ensureHiddenCorridorsTable();
      await pool.query('DELETE FROM saved_corridors WHERE LOWER(TRIM(route_name)) = $1', [cleanKey]);
      await pool.query(
        'INSERT INTO hidden_saved_corridors (route_name_key) VALUES ($1) ON CONFLICT (route_name_key) DO NOTHING',
        [cleanKey]
      );
    } catch (err) {
      console.error('[Supabase deleteCorridor Error]:', err.message);
    }
  },

  async unhideCorridor(routeName) {
    if (!pool || !routeName) return;
    const cleanKey = String(routeName).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!cleanKey) return;
    try {
      await this.ensureHiddenCorridorsTable();
      await pool.query('DELETE FROM hidden_saved_corridors WHERE route_name_key = $1', [cleanKey]);
    } catch (_) {}
  },

  async getHiddenCorridorKeys() {
    if (!pool) return [];
    try {
      await this.ensureHiddenCorridorsTable();
      const res = await pool.query('SELECT route_name_key FROM hidden_saved_corridors');
      return (res?.rows || []).map(r => r.route_name_key).filter(Boolean);
    } catch (_) {
      return [];
    }
  },

  // Sync FASTag Toll transaction to Supabase
  async syncFastagTransaction(tx) {
    if (!pool) return;
    try {
      let supabaseVehId = null;
      if (tx.vehicle_registration_no) {
        const cleanReg = String(tx.vehicle_registration_no).replace(/[\s-]/g, '').toUpperCase().trim();
        const vRes = await pool.query(
          "SELECT id FROM vehicles WHERE UPPER(REPLACE(REPLACE(TRIM(registration_no), '-', ''), ' ', '')) = $1 ORDER BY id DESC LIMIT 1",
          [cleanReg]
        );
        if (vRes.rows.length > 0) supabaseVehId = vRes.rows[0].id;
      }

      const params = [
        tx.transaction_id,
        tx.netc_reference_no,
        tx.tag_id,
        supabaseVehId,
        tx.vehicle_registration_no,
        tx.vehicle_class || 'Commercial Truck (HCV / 3-Axle Truck)',
        tx.route_id || null,
        tx.toll_plaza_name,
        tx.description || tx.toll_plaza_name,
        tx.highway_name || '',
        tx.lat || 23.0125,
        tx.lng || 79.0841,
        tx.amount,
        tx.base_toll_fee || tx.amount,
        tx.gst_amount || 0,
        tx.concessionaire_name || 'National Highways Authority of India (NHAI)',
        tx.gstin || '22AAACN0123M1Z5',
        tx.lane_direction || 'Lane 04 - Dedicated FASTag ETC',
        tx.payment_status || 'SUCCESS',
        tx.crossing_time || new Date().toISOString(),
        tx.wallet_balance_before || 15000,
        tx.wallet_balance_after || 14000
      ];

      const upsertSql = `
        INSERT INTO fastag_transactions (
          transaction_id, netc_reference_no, tag_id, vehicle_id, vehicle_registration_no,
          vehicle_class, route_id, toll_plaza_name, description, highway_name, lat, lng, amount,
          base_toll_fee, gst_amount, concessionaire_name, gstin, lane_direction,
          payment_status, crossing_time, wallet_balance_before, wallet_balance_after
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
        ON CONFLICT (transaction_id) DO UPDATE SET
          toll_plaza_name = EXCLUDED.toll_plaza_name,
          description = EXCLUDED.description,
          amount = EXCLUDED.amount,
          crossing_time = EXCLUDED.crossing_time,
          wallet_balance_before = EXCLUDED.wallet_balance_before,
          wallet_balance_after = EXCLUDED.wallet_balance_after
      `;

      try {
        await pool.query(upsertSql, params);
      } catch (insertErr) {
        if (tx.route_id && /foreign key|routes/i.test(insertErr.message || '')) {
          params[6] = null;
          await pool.query(upsertSql, params);
        } else {
          throw insertErr;
        }
      }
    } catch (err) {
      console.error('[Supabase syncFastag Error]:', err.message);
    }
  },

  // Batch sync FASTag Toll transactions to Supabase with multi-row SQL chunking & deduplication
  async syncFastagTransactionsBatch(txList) {
    if (!pool || !Array.isArray(txList) || txList.length === 0) return;
    try {
      // Deduplicate by transaction_id inside txList so Postgres ON CONFLICT never collides within same statement
      const seenIds = new Set();
      const uniqueTxList = [];
      for (const tx of txList) {
        const idKey = String(tx.transaction_id || '').trim();
        if (!idKey || seenIds.has(idKey)) continue;
        seenIds.add(idKey);
        uniqueTxList.push(tx);
      }
      if (uniqueTxList.length === 0) return;

      // Resolve Supabase vehicle ID for distinct registration_nos
      const regMap = new Map();
      for (const tx of uniqueTxList) {
        const cleanReg = tx.vehicle_registration_no ? String(tx.vehicle_registration_no).replace(/[\s-]/g, '').toUpperCase().trim() : '';
        if (cleanReg && !regMap.has(cleanReg)) {
          regMap.set(cleanReg, null);
        }
      }

      for (const reg of regMap.keys()) {
        try {
          const vRow = await pool.query(
            "SELECT id FROM vehicles WHERE UPPER(REPLACE(REPLACE(TRIM(registration_no), '-', ''), ' ', '')) = $1 ORDER BY id DESC LIMIT 1",
            [reg]
          );
          if (vRow && vRow.rows.length > 0) regMap.set(reg, vRow.rows[0].id);
        } catch (e) { }
      }

      const CHUNK_SIZE = 40;
      for (let i = 0; i < uniqueTxList.length; i += CHUNK_SIZE) {
        const chunk = uniqueTxList.slice(i, i + CHUNK_SIZE);
        const valuePlaceholders = [];
        const queryParams = [];
        let paramIdx = 1;

        for (const tx of chunk) {
          const cleanReg = tx.vehicle_registration_no ? String(tx.vehicle_registration_no).replace(/[\s-]/g, '').toUpperCase().trim() : '';
          const supabaseVehId = (cleanReg ? regMap.get(cleanReg) : null) || tx.vehicle_id || null;
          const placeholders = [];
          const fields = [
            tx.transaction_id,
            tx.netc_reference_no,
            tx.tag_id,
            supabaseVehId,
            tx.vehicle_registration_no,
            tx.vehicle_class || 'Commercial Truck (HCV / 3-Axle Truck)',
            tx.route_id || null,
            tx.toll_plaza_name,
            tx.description || tx.toll_plaza_name,
            tx.highway_name || '',
            Number(tx.lat || 0),
            Number(tx.lng || 0),
            Number(tx.amount || 0),
            Number(tx.base_toll_fee || tx.amount || 0),
            Number(tx.gst_amount || 0),
            tx.concessionaire_name || 'National Highways Authority of India (NHAI)',
            tx.gstin || '22AAACN0123M1Z5',
            tx.lane_direction || 'Lane 04 - Dedicated FASTag ETC',
            tx.payment_status || 'SUCCESS',
            tx.crossing_time ? (typeof tx.crossing_time === 'string' ? tx.crossing_time : new Date(tx.crossing_time).toISOString()) : new Date().toISOString(),
            tx.wallet_balance_before !== undefined && tx.wallet_balance_before !== null && tx.wallet_balance_before !== '' ? Number(tx.wallet_balance_before) : 15000,
            tx.wallet_balance_after !== undefined && tx.wallet_balance_after !== null && tx.wallet_balance_after !== '' ? Number(tx.wallet_balance_after) : 0
          ];

          for (const val of fields) {
            placeholders.push(`$${paramIdx++}`);
            queryParams.push(val);
          }
          valuePlaceholders.push(`(${placeholders.join(', ')})`);
        }

        const sql = `
          INSERT INTO fastag_transactions (
            transaction_id, netc_reference_no, tag_id, vehicle_id, vehicle_registration_no,
            vehicle_class, route_id, toll_plaza_name, description, highway_name, lat, lng, amount,
            base_toll_fee, gst_amount, concessionaire_name, gstin, lane_direction,
            payment_status, crossing_time, wallet_balance_before, wallet_balance_after
          ) VALUES ${valuePlaceholders.join(', ')}
          ON CONFLICT (transaction_id) DO UPDATE SET
            vehicle_id = EXCLUDED.vehicle_id,
            vehicle_registration_no = EXCLUDED.vehicle_registration_no,
            route_id = NULL,
            toll_plaza_name = EXCLUDED.toll_plaza_name,
            description = EXCLUDED.description,
            amount = EXCLUDED.amount,
            crossing_time = EXCLUDED.crossing_time,
            wallet_balance_before = EXCLUDED.wallet_balance_before,
            wallet_balance_after = EXCLUDED.wallet_balance_after
        `;

        try {
          await pool.query(sql, queryParams);
        } catch (batchErr) {
          if (/foreign key|routes/i.test(batchErr.message || '')) {
            for (let cIdx = 0; cIdx < chunk.length; cIdx++) {
              queryParams[cIdx * 22 + 6] = null;
            }
            await pool.query(sql, queryParams);
          } else {
            throw batchErr;
          }
        }
      }
      console.log(`[Supabase] Batch synced ${txList.length} FASTag transactions via multi-row query.`);
    } catch (err) {
      console.error('[Supabase syncFastagTransactionsBatch Error]:', err.message);
    }
  },

  // Log user / admin login event into Supabase
  async logUserLogin(login) {
    if (!pool) return;
    try {
      await pool.query(`
        INSERT INTO user_logins (
          user_id, email, user_name, role, ip_address, user_agent, device_type, login_status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [
        login.user_id || null,
        login.email,
        login.user_name || null,
        login.role || 'user',
        login.ip_address || '127.0.0.1',
        login.user_agent || 'Unknown Browser',
        login.device_type || 'Desktop/Mobile',
        login.login_status || 'SUCCESS'
      ]);
      console.log(`[Supabase] Logged login event for: ${login.email} (${login.login_status})`);
    } catch (err) {
      console.error('[Supabase logUserLogin Error]:', err.message);
    }
  },

  // Sync vehicle allocation to Supabase
  async syncVehicleAllocation(alloc) {
    if (!pool) return;
    try {
      let vehId = alloc.vehicle_id;
      if (alloc.registration_no) {
        const vRow = await pool.query('SELECT id FROM vehicles WHERE registration_no = $1', [alloc.registration_no]);
        if (vRow.rows.length > 0) vehId = vRow.rows[0].id;
      }
      let usrId = alloc.user_id;
      if (alloc.user_phone || alloc.user_email) {
        const uRow = await pool.query('SELECT id FROM users WHERE phone = $1 OR email = $2', [alloc.user_phone || '', alloc.user_email || '']);
        if (uRow.rows.length > 0) usrId = uRow.rows[0].id;
      }

      if (!vehId || !usrId) {
        console.warn(`[Supabase Allocation Log] Skipped: vehId=${vehId}, usrId=${usrId}`);
        return;
      }

      const existing = await pool.query('SELECT id FROM vehicle_allocations WHERE vehicle_id = $1 AND user_id = $2', [vehId, usrId]);
      if (existing.rows.length > 0) {
        await pool.query('UPDATE vehicle_allocations SET allocation_status = $1, notes = $2 WHERE id = $3', [
          alloc.allocation_status || 'ACTIVE',
          alloc.notes || 'Admin vehicle & route corridor allotment',
          existing.rows[0].id
        ]);
        console.log(`[Supabase Log] Updated vehicle allocation: Vehicle ${vehId} -> User ${usrId}`);
        return;
      }

      await pool.query(`
        INSERT INTO vehicle_allocations (
          vehicle_id, user_id, allocated_by, route_id, allocation_status, notes
        ) VALUES ($1, $2, $3, $4, $5, $6)
      `, [
        vehId,
        usrId,
        alloc.allocated_by || null,
        alloc.route_id || null,
        alloc.allocation_status || 'ACTIVE',
        alloc.notes || 'Admin vehicle & route corridor allotment'
      ]);
      console.log(`[Supabase Log] Created vehicle allocation: Vehicle ${vehId} -> User ${usrId}`);
    } catch (err) {
      console.error('[Supabase syncVehicleAllocation Error]:', err.message);
    }
  },

  // Hydrate local SQLite from live Supabase on server start (ensures persistent storage on Render)
  async syncFromSupabaseToSqlite(localDb) {
    if (!pool) return;
    const t0 = Date.now();
    try {
      console.log('>>> [Supabase -> SQLite] Hydrating live cloud data into local database...');
      // Temporarily disable foreign keys during hydration so differing IDs across tables don't block restore
      try { localDb.pragma('foreign_keys = OFF'); } catch (e) { }

      await this.ensureCorridorsTable();
      await this.ensureRoutesColumns();

      // Parallel fetch from Supabase
      const [usersRes, vehRes, routeRes, allocRes, fastagRes, corridorsRes] = await Promise.all([
        pool.query('SELECT * FROM users').catch(e => { console.error('[Hydration Users Query Error]:', e.message); return { rows: [] }; }),
        pool.query('SELECT * FROM vehicles').catch(e => { console.error('[Hydration Vehicles Query Error]:', e.message); return { rows: [] }; }),
        pool.query('SELECT * FROM routes').catch(e => { console.error('[Hydration Routes Query Error]:', e.message); return { rows: [] }; }),
        pool.query('SELECT * FROM vehicle_allocations').catch(e => { console.error('[Hydration Alloc Query Error]:', e.message); return { rows: [] }; }),
        pool.query('SELECT * FROM fastag_transactions').catch(e => { console.error('[Hydration Fastag Query Error]:', e.message); return { rows: [] }; }),
        pool.query('SELECT * FROM saved_corridors').catch(e => { console.error('[Hydration Corridors Query Error]:', e.message); return { rows: [] }; })
      ]);

      console.log(`>>> [Supabase -> SQLite] Fetched cloud data in ${Date.now() - t0}ms: Users=${usersRes.rows.length}, Vehicles=${vehRes.rows.length}, FASTag=${fastagRes.rows.length}`);

      // 1. Sync Users into SQLite safely (match by email, never wipe local user IDs via INSERT OR REPLACE)
      const supabaseToLocalUserMap = new Map();
      if (usersRes.rows.length > 0) {
        try {
          const uCols = localDb.prepare('PRAGMA table_info(users)').all().map(c => c.name);
          if (!uCols.includes('show_fastag_tab')) {
            localDb.exec('ALTER TABLE users ADD COLUMN show_fastag_tab INTEGER DEFAULT 1');
          }
        } catch (_) {}

        const findUserByEmail = localDb.prepare('SELECT id FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) LIMIT 1');
        const findUserById = localDb.prepare('SELECT id, email FROM users WHERE id = ?');
        const updateUserStmt = localDb.prepare(`
          UPDATE users SET
            name = ?, email = ?, password = COALESCE(?, password), phone = ?, role = ?, status = ?, avatar_color = ?, company_name = COALESCE(?, company_name), show_fastag_tab = COALESCE(?, show_fastag_tab)
          WHERE id = ?
        `);
        const insertUserWithId = localDb.prepare(`
          INSERT INTO users (id, name, email, password, phone, role, status, avatar_color, company_name, show_fastag_tab)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertUserAuto = localDb.prepare(`
          INSERT INTO users (name, email, password, phone, role, status, avatar_color, company_name, show_fastag_tab)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const syncUsersTx = localDb.transaction((users) => {
          for (const u of users) {
            const cleanEmail = String(u.email || '').trim().toLowerCase();
            const showFastag = (u.show_fastag_tab === undefined || u.show_fastag_tab === null)
              ? 1
              : (u.show_fastag_tab === true || Number(u.show_fastag_tab) === 1 ? 1 : 0);
            const existingByEmail = cleanEmail ? findUserByEmail.get(cleanEmail) : null;
            if (existingByEmail) {
              updateUserStmt.run(
                u.name, cleanEmail, u.password || null, u.phone || null,
                u.role || 'user', u.status || 'active',
                u.avatar_color || '#E60012', u.company_name || null, showFastag,
                existingByEmail.id
              );
              supabaseToLocalUserMap.set(u.id, existingByEmail.id);
            } else {
              const idOccupied = findUserById.get(u.id);
              if (!idOccupied) {
                insertUserWithId.run(
                  u.id, u.name, cleanEmail, u.password, u.phone || null,
                  u.role || 'user', u.status || 'active',
                  u.avatar_color || '#E60012', u.company_name || null, showFastag
                );
                supabaseToLocalUserMap.set(u.id, u.id);
              } else {
                const info = insertUserAuto.run(
                  u.name, cleanEmail, u.password, u.phone || null,
                  u.role || 'user', u.status || 'active',
                  u.avatar_color || '#E60012', u.company_name || null, showFastag
                );
                supabaseToLocalUserMap.set(u.id, Number(info.lastInsertRowid));
              }
            }
          }
        });
        syncUsersTx(usersRes.rows);
      }

      // 2. Sync Vehicles into SQLite safely (match by registration_no + user, never overwrite unrelated local vehicles on ID conflict)
      const normReg = (r) => String(r || '').replace(/[\s-]/g, '').toUpperCase().trim();
      const supabaseToLocalVehMap = new Map();
      if (vehRes.rows.length > 0) {
        const localVehById = new Map();
        const localVehByRegUser = new Map();
        for (const lv of localDb.prepare('SELECT id, registration_no, assigned_user_id FROM vehicles ORDER BY id ASC').all()) {
          localVehById.set(lv.id, lv);
          const rk = `${normReg(lv.registration_no)}|${lv.assigned_user_id || 0}`;
          if (normReg(lv.registration_no)) localVehByRegUser.set(rk, lv.id);
        }

        const updateVehStmt = localDb.prepare(`
          UPDATE vehicles SET
            registration_no = ?, name_model = ?, vehicle_type = ?,
            device_id = COALESCE(?, device_id), imei_number = COALESCE(?, imei_number),
            chassis_number = COALESCE(?, chassis_number), fuel_type = COALESCE(?, fuel_type),
            assigned_user_id = COALESCE(?, assigned_user_id), status = ?,
            current_speed = ?, max_speed_limit = ?, current_lat = ?, current_lng = ?,
            odometer_km = ?, axle_type = ?, owner_name = COALESCE(?, owner_name),
            total_toll_fee = MAX(?, COALESCE(total_toll_fee, 0))
          WHERE id = ?
        `);
        const insertVehWithId = localDb.prepare(`
          INSERT INTO vehicles (
            id, registration_no, name_model, vehicle_type, device_id, imei_number, chassis_number,
            fuel_type, assigned_user_id, status, current_speed, max_speed_limit, current_lat, current_lng,
            odometer_km, axle_type, owner_name, total_toll_fee
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertVehAuto = localDb.prepare(`
          INSERT INTO vehicles (
            registration_no, name_model, vehicle_type, device_id, imei_number, chassis_number,
            fuel_type, assigned_user_id, status, current_speed, max_speed_limit, current_lat, current_lng,
            odometer_km, axle_type, owner_name, total_toll_fee
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const syncVehiclesTx = localDb.transaction((vehs) => {
          for (const v of vehs) {
            let localUserId = v.assigned_user_id ? (supabaseToLocalUserMap.get(v.assigned_user_id) || v.assigned_user_id) : null;
            if (localUserId) {
              const userExists = localDb.prepare('SELECT id FROM users WHERE id = ?').get(localUserId);
              if (!userExists) localUserId = null;
            }
            if (!localUserId && v.owner_name) {
              const matchedUser = localDb.prepare('SELECT id FROM users WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) OR LOWER(TRIM(company_name)) = LOWER(TRIM(?))').get(v.owner_name, v.owner_name);
              if (matchedUser) localUserId = matchedUser.id;
            }

            const cleanR = normReg(v.registration_no);
            const rk = `${cleanR}|${localUserId || 0}`;
            let targetLocalId = cleanR ? localVehByRegUser.get(rk) : null;
            if (!targetLocalId && localVehById.has(v.id) && normReg(localVehById.get(v.id).registration_no) === cleanR) {
              targetLocalId = v.id;
            }

            if (targetLocalId) {
              updateVehStmt.run(
                v.registration_no, v.name_model, v.vehicle_type, v.device_id || null, v.imei_number || null,
                v.chassis_number || null, v.fuel_type || 'Diesel', localUserId,
                v.status || 'stop', v.current_speed || 0, v.max_speed_limit || 80,
                v.current_lat || 23.0125, v.current_lng || 79.0841, v.odometer_km || 0,
                v.axle_type || '3-Axle Rigid', v.owner_name || null, v.total_toll_fee || 0,
                targetLocalId
              );
              supabaseToLocalVehMap.set(v.id, targetLocalId);
            } else if (!localVehById.has(v.id)) {
              insertVehWithId.run(
                v.id, v.registration_no, v.name_model, v.vehicle_type, v.device_id || null, v.imei_number || null,
                v.chassis_number || null, v.fuel_type || 'Diesel', localUserId,
                v.status || 'stop', v.current_speed || 0, v.max_speed_limit || 80,
                v.current_lat || 23.0125, v.current_lng || 79.0841, v.odometer_km || 0,
                v.axle_type || '3-Axle Rigid', v.owner_name || null, v.total_toll_fee || 0
              );
              localVehById.set(v.id, { id: v.id, registration_no: v.registration_no, assigned_user_id: localUserId });
              if (cleanR) localVehByRegUser.set(rk, v.id);
              supabaseToLocalVehMap.set(v.id, v.id);
            } else {
              // Avoid overwriting an unrelated local vehicle occupying v.id — allocate a fresh local ID
              const info = insertVehAuto.run(
                v.registration_no, v.name_model, v.vehicle_type, v.device_id || null, v.imei_number || null,
                v.chassis_number || null, v.fuel_type || 'Diesel', localUserId,
                v.status || 'stop', v.current_speed || 0, v.max_speed_limit || 80,
                v.current_lat || 23.0125, v.current_lng || 79.0841, v.odometer_km || 0,
                v.axle_type || '3-Axle Rigid', v.owner_name || null, v.total_toll_fee || 0
              );
              const newLocalId = Number(info.lastInsertRowid);
              localVehById.set(newLocalId, { id: newLocalId, registration_no: v.registration_no, assigned_user_id: localUserId });
              if (cleanR) localVehByRegUser.set(rk, newLocalId);
              supabaseToLocalVehMap.set(v.id, newLocalId);
            }
          }
        });
        syncVehiclesTx(vehRes.rows);
      }

      // 3. Sync Routes (Safely restore missing routes without EVER overwriting local fleet routes)
      if (routeRes && routeRes.rows.length > 0) {
        const existingRouteIds = new Set(localDb.prepare('SELECT id FROM routes').all().map(r => r.id));
        const insertRoute = localDb.prepare(`
          INSERT OR IGNORE INTO routes (
            id, vehicle_id, route_name, start_location_name, start_address, start_lat, start_lng,
            end_location_name, end_address, end_lat, end_lng, total_distance_km, estimated_travel_time_min,
            overview_polyline, route_color, waypoints_json, toll_gates_json, alternative_routes_json,
            trip_date, end_trip_date, start_trip_time, end_trip_time, is_active,
            total_toll_fee, stoppages_count, toll_gates_count, vehicle_registration_no, operational_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const syncRoutesTx = localDb.transaction((routes) => {
          for (const r of routes) {
            // NEVER overwrite existing local SQLite routes
            if (existingRouteIds.has(r.id)) {
              continue;
            }

            let regNo = r.vehicle_registration_no ? r.vehicle_registration_no.trim().toUpperCase() : null;
            if (!regNo && r.route_name) {
              const match = r.route_name.match(/^([A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{4})/i);
              if (match) regNo = match[1].toUpperCase();
            }

            let localVehId = null;
            if (regNo) {
              const locV = localDb.prepare('SELECT id FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM(?)) ORDER BY id DESC LIMIT 1').get(regNo);
              if (locV) localVehId = locV.id;
            }
            if (!localVehId && r.vehicle_id) {
              const checkId = localDb.prepare('SELECT id FROM vehicles WHERE id = ?').get(r.vehicle_id);
              if (checkId) localVehId = checkId.id;
            }

            try {
              insertRoute.run(
                r.id, localVehId, r.route_name, r.start_location_name, r.start_address || '', r.start_lat, r.start_lng,
                r.end_location_name, r.end_address || '', r.end_lat, r.end_lng, r.total_distance_km, r.estimated_travel_time_min,
                r.overview_polyline || '', r.route_color || '#E60012', r.waypoints_json || '[]', r.toll_gates_json || '[]',
                r.alternative_routes_json || '[]', r.trip_date || null, r.end_trip_date || r.trip_date || null, r.start_trip_time || null, r.end_trip_time || null,
                r.is_active !== undefined ? r.is_active : 1,
                Number(r.total_toll_fee) || 0, Number(r.stoppages_count) || 0, Number(r.toll_gates_count) || 0, regNo || null,
                r.operational_status || 'stop'
              );
              existingRouteIds.add(r.id);
            } catch (_) {}
          }
        });
        syncRoutesTx(routeRes.rows);

        // Reconcile and heal routes linkage in local database permanently
        try {
          localDb.prepare(`
            UPDATE routes SET vehicle_id = (
              SELECT v.id FROM vehicles v 
              WHERE LOWER(TRIM(v.registration_no)) = LOWER(TRIM(routes.vehicle_registration_no))
              ORDER BY v.id DESC LIMIT 1
            )
            WHERE vehicle_registration_no IS NOT NULL 
              AND (vehicle_id IS NULL OR vehicle_id NOT IN (SELECT id FROM vehicles))
          `).run();

          localDb.prepare(`
            UPDATE routes SET vehicle_registration_no = (
              SELECT v.registration_no FROM vehicles v WHERE v.id = routes.vehicle_id
            )
            WHERE (vehicle_registration_no IS NULL OR vehicle_registration_no = '') 
              AND vehicle_id IS NOT NULL 
              AND vehicle_id IN (SELECT id FROM vehicles)
          `).run();

          if (typeof localDb.backupRoutesToFile === 'function') {
            localDb.backupRoutesToFile();
          }
        } catch (_) { }
      }

      // 4. Sync Vehicle Allocations (map Supabase IDs -> local SQLite IDs safely without overwriting)
      if (allocRes && allocRes.rows.length > 0) {
        const findAlloc = localDb.prepare('SELECT id FROM vehicle_allocations WHERE vehicle_id = ? AND user_id = ? LIMIT 1');
        const insertAllocAuto = localDb.prepare(`
          INSERT INTO vehicle_allocations (
            vehicle_id, user_id, allocated_by, route_id, allocation_status, notes
          ) VALUES (?, ?, ?, ?, ?, ?)
        `);
        const syncAllocTx = localDb.transaction((allocs) => {
          for (const a of allocs) {
            const locVehId = supabaseToLocalVehMap.get(a.vehicle_id) || a.vehicle_id;
            const locUsrId = supabaseToLocalUserMap.get(a.user_id) || a.user_id;
            if (!locVehId || !locUsrId) continue;
            const exists = findAlloc.get(locVehId, locUsrId);
            if (!exists) {
              try {
                insertAllocAuto.run(
                  locVehId, locUsrId, a.allocated_by || 1,
                  a.route_id || null, a.allocation_status || 'ACTIVE',
                  a.notes || 'Admin vehicle & route corridor allotment'
                );
              } catch (_) { }
            }
          }
        });
        syncAllocTx(allocRes.rows);
      }

      // Auto-heal missing vehicle allocations for any vehicle that has an assigned user
      try {
        localDb.exec(`
          INSERT OR IGNORE INTO vehicle_allocations (vehicle_id, user_id, allocated_by, allocation_status, notes)
          SELECT id, assigned_user_id, 1, 'active', 'Auto-restored allocation'
          FROM vehicles
          WHERE assigned_user_id IS NOT NULL;
        `);
      } catch (e) { }

      // 5. Sync FASTag Transactions (Single SQLite transaction, normalized & deduplicated)
      if (fastagRes && fastagRes.rows.length > 0) {
        const normReg = (r) => String(r || '').replace(/[\s-]/g, '').toUpperCase().trim();
        const regToVehId = new Map();
        for (const v of localDb.prepare('SELECT id, registration_no FROM vehicles ORDER BY id ASC').all()) {
          const key = normReg(v.registration_no);
          if (key) regToVehId.set(key, v.id);
        }

        const insertTx = localDb.prepare(`
          INSERT INTO fastag_transactions (
            transaction_id, netc_reference_no, tag_id, vehicle_id, vehicle_registration_no,
            vehicle_class, route_id, toll_plaza_name, description, highway_name, lat, lng, amount,
            base_toll_fee, gst_amount, concessionaire_name, gstin, lane_direction,
            payment_status, crossing_time, wallet_balance_before, wallet_balance_after
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(transaction_id) DO UPDATE SET
            vehicle_id = COALESCE(excluded.vehicle_id, fastag_transactions.vehicle_id),
            vehicle_registration_no = excluded.vehicle_registration_no,
            toll_plaza_name = excluded.toll_plaza_name,
            description = excluded.description,
            amount = excluded.amount,
            crossing_time = excluded.crossing_time,
            wallet_balance_before = excluded.wallet_balance_before,
            wallet_balance_after = excluded.wallet_balance_after
        `);

        const syncTxsTx = localDb.transaction((txs) => {
          for (const tx of txs) {
            const localVehId = regToVehId.get(normReg(tx.vehicle_registration_no)) || null;
            const balBefore = tx.wallet_balance_before !== undefined && tx.wallet_balance_before !== null && tx.wallet_balance_before !== '' ? Number(tx.wallet_balance_before) : 15000;
            const balAfter = tx.wallet_balance_after !== undefined && tx.wallet_balance_after !== null && tx.wallet_balance_after !== '' ? Number(tx.wallet_balance_after) : 0;
            insertTx.run(
              tx.transaction_id, tx.netc_reference_no, tx.tag_id,
              localVehId, tx.vehicle_registration_no,
              tx.vehicle_class || 'Commercial Truck (HCV / 3-Axle Truck)', tx.route_id,
              tx.toll_plaza_name, tx.description || tx.toll_plaza_name, tx.highway_name || '',
              Number(tx.lat || 0), Number(tx.lng || 0), Number(tx.amount || 0),
              Number(tx.base_toll_fee || tx.amount || 0), Number(tx.gst_amount || 0),
              tx.concessionaire_name || 'National Highways Authority of India (NHAI)',
              tx.gstin || '22AAACN0123M1Z5',
              tx.lane_direction || 'Lane 04 - Dedicated FASTag ETC',
              tx.payment_status || 'SUCCESS',
              tx.crossing_time ? (typeof tx.crossing_time === 'string' ? tx.crossing_time : new Date(tx.crossing_time).toISOString()) : new Date().toISOString(),
              balBefore, balAfter
            );
          }
        });
        syncTxsTx(fastagRes.rows);
        if (typeof localDb.cleanupDuplicateFastagTransactions === 'function') {
          localDb.cleanupDuplicateFastagTransactions();
        }
      }

      // 6. Sync Saved Corridors permanently between Cloud Supabase & Local SQLite
      if (corridorsRes && corridorsRes.rows && corridorsRes.rows.length > 0) {
        const insertCorridor = localDb.prepare(`
          INSERT INTO saved_corridors (
            route_name, start_location_name, start_address, start_lat, start_lng,
            end_location_name, end_address, end_lat, end_lng,
            total_distance_km, estimated_travel_time_min,
            overview_polyline, waypoints_json, toll_gates_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const existingLocalCorrs = new Set(localDb.prepare('SELECT LOWER(TRIM(route_name)) as n FROM saved_corridors').all().map(r => r.n));
        for (const cr of corridorsRes.rows) {
          const normName = (cr.route_name || '').toLowerCase().trim();
          if (normName && !existingLocalCorrs.has(normName)) {
            try {
              insertCorridor.run(
                cr.route_name, cr.start_location_name, cr.start_address || '', cr.start_lat, cr.start_lng,
                cr.end_location_name, cr.end_address || '', cr.end_lat, cr.end_lng,
                cr.total_distance_km || 0, cr.estimated_travel_time_min || 0,
                cr.overview_polyline || '', cr.waypoints_json || '[]', cr.toll_gates_json || '[]'
              );
              existingLocalCorrs.add(normName);
            } catch (_) { }
          }
        }
      }

      // Also ensure any local corridors are pushed to Cloud Supabase
      try {
        const cloudCorridorNames = new Set((corridorsRes?.rows || []).map(c => (c.route_name || '').toLowerCase().trim()));
        const localCorridors = localDb.prepare('SELECT * FROM saved_corridors').all();
        for (const lc of localCorridors) {
          const normName = (lc.route_name || '').toLowerCase().trim();
          if (normName && !cloudCorridorNames.has(normName)) {
            await this.syncCorridor(lc);
          }
        }
      } catch (_) { }

      // 7. Re-enable foreign keys & flush WAL
      localDb.pragma('foreign_keys = ON');
      localDb.pragma('wal_checkpoint(FULL)');

      // 7. Push any local SQLite users/vehicles/routes created offline or before sync that aren't in Cloud Supabase yet
      const cloudUserEmails = new Set((usersRes.rows || []).map(u => String(u.email || '').trim().toLowerCase()).filter(Boolean));
      const unsyncedUsers = localDb.prepare('SELECT * FROM users').all().filter(u => u.email && !cloudUserEmails.has(String(u.email).trim().toLowerCase()));
      if (unsyncedUsers.length > 0) {
        console.log(`>>> [Supabase Sync] Pushing ${unsyncedUsers.length} unsynced local users to Cloud Supabase...`);
        for (const uu of unsyncedUsers) {
          await this.syncUser(uu);
        }
      }

      const supabaseVehRegUserKeys = new Set((vehRes.rows || []).map(v => `${normReg(v.registration_no)}|${v.assigned_user_id ? (supabaseToLocalUserMap.get(v.assigned_user_id) || v.assigned_user_id) : 0}`));
      const unsyncedVehs = localDb.prepare('SELECT * FROM vehicles').all().filter(v => !supabaseVehRegUserKeys.has(`${normReg(v.registration_no)}|${v.assigned_user_id || 0}`));
      if (unsyncedVehs.length > 0) {
        console.log(`>>> [Supabase Sync] Pushing ${unsyncedVehs.length} unsynced vehicles to Cloud Supabase...`);
        for (const uv of unsyncedVehs) {
          await this.syncVehicle(uv, localDb);
        }
      }

      // Check if any local SQLite routes were created offline or manually, and push ONLY those missing
      const supabaseRouteIds = new Set((routeRes.rows || []).map(r => r.id));
      const unsyncedRoutes = localDb.prepare('SELECT * FROM routes').all().filter(r => !supabaseRouteIds.has(r.id));
      if (unsyncedRoutes.length > 0) {
        console.log(`>>> [Supabase Sync] Pushing ${unsyncedRoutes.length} unsynced routes to Cloud Supabase...`);
        for (const ur of unsyncedRoutes) {
          await this.syncRoute(ur);
        }
      }

      console.log(`>>> [Supabase -> SQLite] Hydration complete in ${Date.now() - t0}ms! Total local vehicles: ${localDb.prepare('SELECT count(*) as c FROM vehicles').get().c}`);
    } catch (err) {
      console.error('[Supabase -> SQLite Sync Error]:', err.message);
    }
  }
};

module.exports = supabaseService;
