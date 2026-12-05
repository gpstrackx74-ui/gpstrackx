const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');

const dbPath = path.join(__dirname, 'fleet.db');
const db = new Database(dbPath);
const routesBackupPath = path.join(__dirname, 'routes_backup.json');


  // 6. Saved Corridors / Excel Imported Routes Table
  db.exec(`
    CREATE TABLE IF NOT EXISTS saved_corridors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      route_name TEXT NOT NULL,
      start_location_name TEXT NOT NULL,
      start_address TEXT,
      start_lat REAL NOT NULL,
      start_lng REAL NOT NULL,
      end_location_name TEXT NOT NULL,
      end_address TEXT,
      end_lat REAL NOT NULL,
      end_lng REAL NOT NULL,
      total_distance_km REAL DEFAULT 0,
      estimated_travel_time_min INTEGER DEFAULT 0,
      overview_polyline TEXT,
      waypoints_json TEXT DEFAULT '[]',
      toll_gates_json TEXT DEFAULT '[]',
      alternative_routes_json TEXT DEFAULT '[]',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

// Enable foreign keys and WAL mode for high performance
db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');

function initializeDatabase() {
  // 1. Users table
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      password TEXT NOT NULL,
      phone TEXT,
      role TEXT DEFAULT 'user' CHECK(role IN ('admin', 'user')),
      status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
      avatar_color TEXT DEFAULT '#EF4444',
      company_name TEXT,
      show_fastag_tab INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 2. Vehicles table
  db.exec(`
    CREATE TABLE IF NOT EXISTS vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      registration_no TEXT NOT NULL,
      name_model TEXT NOT NULL,
      vehicle_type TEXT NOT NULL,
      device_id TEXT,
      imei_number TEXT,
      chassis_number TEXT,
      fuel_type TEXT DEFAULT 'Diesel',
      assigned_user_id INTEGER,
      status TEXT DEFAULT 'stop' CHECK(status IN ('active', 'inactive', 'moving', 'stopped', 'stop', 'parking')),
      current_speed REAL DEFAULT 0,
      max_speed_limit REAL DEFAULT 80,
      current_lat REAL,
      current_lng REAL,
      odometer_km REAL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (assigned_user_id) REFERENCES users(id) ON DELETE SET NULL
    );
  `);

  // 3. Routes table
  db.exec(`
    CREATE TABLE IF NOT EXISTS routes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER,
      route_name TEXT NOT NULL,
      start_location_name TEXT NOT NULL,
      start_address TEXT NOT NULL,
      start_lat REAL NOT NULL,
      start_lng REAL NOT NULL,
      end_location_name TEXT NOT NULL,
      end_address TEXT NOT NULL,
      end_lat REAL NOT NULL,
      end_lng REAL NOT NULL,
      total_distance_km REAL NOT NULL,
      estimated_travel_time_min INTEGER NOT NULL,
      overview_polyline TEXT,
      route_color TEXT DEFAULT '#EF4444',
      waypoints_json TEXT DEFAULT '[]',
      toll_gates_json TEXT DEFAULT '[]',
      alternative_routes_json TEXT DEFAULT '[]',
      trip_date TEXT,
      end_trip_date TEXT,
      start_trip_time TEXT,
      end_trip_time TEXT,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE
    );
  `);

  // Ensure migration columns exist in users table
  try {
    const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
    if (!userCols.includes('company_name')) {
      db.exec('ALTER TABLE users ADD COLUMN company_name TEXT');
    }
    if (!userCols.includes('show_fastag_tab')) {
      db.exec('ALTER TABLE users ADD COLUMN show_fastag_tab INTEGER DEFAULT 1');
    }
  } catch (e) {}

  // Ensure migration columns exist in vehicles table
  try {
    const vehCols = db.prepare('PRAGMA table_info(vehicles)').all().map(c => c.name);
    if (!vehCols.includes('axle_type')) {
      db.exec("ALTER TABLE vehicles ADD COLUMN axle_type TEXT DEFAULT '4-axle'");
    }
    if (!vehCols.includes('start_trip_time')) {
      db.exec("ALTER TABLE vehicles ADD COLUMN start_trip_time TEXT DEFAULT '08:00'");
    }
    if (!vehCols.includes('end_trip_time')) {
      db.exec("ALTER TABLE vehicles ADD COLUMN end_trip_time TEXT DEFAULT '18:00'");
    }
    if (!vehCols.includes('total_toll_fee')) {
      db.exec("ALTER TABLE vehicles ADD COLUMN total_toll_fee REAL DEFAULT 340");
    }
    if (!vehCols.includes('stoppages_count')) {
      db.exec("ALTER TABLE vehicles ADD COLUMN stoppages_count INTEGER DEFAULT 2");
    }
    if (!vehCols.includes('owner_name')) {
      db.exec("ALTER TABLE vehicles ADD COLUMN owner_name TEXT");
    }

    // Migrate vehicles table if schema still has UNIQUE on registration_no or does not include 'stop' status
    const vehSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='vehicles'").get();
    if (vehSchema && vehSchema.sql && (vehSchema.sql.includes("registration_no TEXT UNIQUE") || !vehSchema.sql.includes("'stop'"))) {
      console.log('[Database] Migrating vehicles table to support non-global-unique registration_no across multiple users and stop status...');
      db.pragma('foreign_keys = OFF');
      db.exec(`
        CREATE TABLE vehicles_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          registration_no TEXT NOT NULL,
          name_model TEXT NOT NULL,
          vehicle_type TEXT NOT NULL,
          device_id TEXT,
          imei_number TEXT,
          chassis_number TEXT,
          fuel_type TEXT DEFAULT 'Diesel',
          assigned_user_id INTEGER,
          status TEXT DEFAULT 'stop' CHECK(status IN ('active', 'inactive', 'moving', 'stopped', 'stop', 'parking')),
          current_speed REAL DEFAULT 0,
          max_speed_limit REAL DEFAULT 80,
          current_lat REAL,
          current_lng REAL,
          odometer_km REAL DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          axle_type TEXT DEFAULT '3-Axle Rigid',
          start_trip_time TEXT DEFAULT '08:00',
          end_trip_time TEXT DEFAULT '18:00',
          total_toll_fee REAL DEFAULT 0,
          stoppages_count INTEGER DEFAULT 0,
          owner_name TEXT,
          FOREIGN KEY (assigned_user_id) REFERENCES users(id) ON DELETE SET NULL
        );
        INSERT INTO vehicles_new (
          id, registration_no, name_model, vehicle_type, device_id, imei_number, chassis_number,
          fuel_type, assigned_user_id, status, current_speed, max_speed_limit, current_lat, current_lng,
          odometer_km, created_at, updated_at, axle_type, start_trip_time, end_trip_time, total_toll_fee, stoppages_count, owner_name
        )
        SELECT 
          id, registration_no, name_model, vehicle_type, device_id, imei_number, chassis_number,
          fuel_type, assigned_user_id, status, current_speed, max_speed_limit, current_lat, current_lng,
          odometer_km, created_at, updated_at, axle_type, start_trip_time, end_trip_time, total_toll_fee, stoppages_count, owner_name
        FROM vehicles;
        DROP TABLE vehicles;
        ALTER TABLE vehicles_new RENAME TO vehicles;
        CREATE INDEX IF NOT EXISTS idx_vehicles_reg_user ON vehicles(registration_no, assigned_user_id);
        CREATE INDEX IF NOT EXISTS idx_vehicles_reg ON vehicles(registration_no);
      `);
      db.pragma('foreign_keys = ON');
      console.log('[Database] Vehicles table migration completed successfully: Multiple users can now have vehicles with the same registration number!');
    }

    // Clean up fake/auto-generated IMEIs (Only retain IMEIs officially registered in hardwareGpsDb)
    try {
      const { getAllDevices } = require('./hardwareGpsDb.js');
      const validDevices = getAllDevices();
      const validImeis = new Set((validDevices || []).map(d => String(d.imei).trim()));
      const allVehsWithImei = db.prepare('SELECT id, imei_number FROM vehicles WHERE imei_number IS NOT NULL').all();
      const clearStmt = db.prepare('UPDATE vehicles SET imei_number = NULL WHERE id = ?');
      let clearedCount = 0;
      for (const v of allVehsWithImei) {
        if (!validImeis.has(String(v.imei_number).trim())) {
          clearStmt.run(v.id);
          clearedCount++;
        }
      }
      if (clearedCount > 0) {
        console.log(`[Database] Cleaned up ${clearedCount} fake/unregistered IMEIs from vehicles table.`);
      }
    } catch (e) {
      console.warn('[Database IMEI Cleanup Warning]:', e.message);
    }
  } catch (e) {
    console.error('[Database Vehicles Migration Warning]:', e.message);
  }

  // Ensure migration columns exist in routes table
  try {
    const routeCols = db.prepare('PRAGMA table_info(routes)').all().map(c => c.name);
    if (!routeCols.includes('trip_date')) {
      db.exec('ALTER TABLE routes ADD COLUMN trip_date TEXT');
    }
    if (!routeCols.includes('start_trip_time')) {
      db.exec('ALTER TABLE routes ADD COLUMN start_trip_time TEXT');
    }
    if (!routeCols.includes('end_trip_time')) {
      db.exec('ALTER TABLE routes ADD COLUMN end_trip_time TEXT');
    }
    if (!routeCols.includes('end_trip_date')) {
      db.exec('ALTER TABLE routes ADD COLUMN end_trip_date TEXT');
    }
    if (!routeCols.includes('operational_status')) {
      db.exec("ALTER TABLE routes ADD COLUMN operational_status TEXT DEFAULT 'stop'");
    }
    if (!routeCols.includes('total_toll_fee')) {
      db.exec('ALTER TABLE routes ADD COLUMN total_toll_fee REAL DEFAULT 0');
    }
    if (!routeCols.includes('stoppages_count')) {
      db.exec('ALTER TABLE routes ADD COLUMN stoppages_count INTEGER DEFAULT 0');
    }
    if (!routeCols.includes('toll_gates_count')) {
      db.exec('ALTER TABLE routes ADD COLUMN toll_gates_count INTEGER DEFAULT 0');
    }
    if (!routeCols.includes('vehicle_registration_no')) {
      db.exec('ALTER TABLE routes ADD COLUMN vehicle_registration_no TEXT');
    }
  } catch (e) {}

  // 4. Stoppages table
  db.exec(`
    CREATE TABLE IF NOT EXISTS stoppages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      route_id INTEGER NOT NULL,
      sequence_order INTEGER NOT NULL,
      name TEXT NOT NULL,
      address TEXT,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      stop_duration_mins INTEGER DEFAULT 15,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (route_id) REFERENCES routes(id) ON DELETE CASCADE
    );
  `);

  // 5. Manual Toll Gates table
  db.exec(`
    CREATE TABLE IF NOT EXISTS manual_toll_gates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      route_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      charges REAL DEFAULT 0,
      toll_type TEXT DEFAULT 'Highway Plaza',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (route_id) REFERENCES routes(id) ON DELETE CASCADE
    );
  `);

  // 6. Settings table
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // 7. Fastag Transactions & Invoices table
  db.exec(`
    CREATE TABLE IF NOT EXISTS fastag_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id TEXT UNIQUE NOT NULL,
      netc_reference_no TEXT NOT NULL,
      tag_id TEXT NOT NULL,
      vehicle_id INTEGER,
      vehicle_registration_no TEXT NOT NULL,
      vehicle_class TEXT DEFAULT 'Commercial Truck (HCV / 3-Axle Truck)',
      route_id INTEGER,
      toll_plaza_name TEXT NOT NULL,
      highway_name TEXT,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      amount REAL NOT NULL,
      base_toll_fee REAL NOT NULL,
      gst_amount REAL DEFAULT 0,
      concessionaire_name TEXT DEFAULT 'National Highways Authority of India (NHAI)',
      gstin TEXT DEFAULT '22AAACN0123M1Z5',
      lane_direction TEXT DEFAULT 'Lane 04 - Northbound (FASTag ETC)',
      payment_status TEXT DEFAULT 'SUCCESS',
      crossing_time DATETIME DEFAULT CURRENT_TIMESTAMP,
      wallet_balance_before REAL DEFAULT 15000,
      wallet_balance_after REAL DEFAULT 14660,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE SET NULL,
      FOREIGN KEY (route_id) REFERENCES routes(id) ON DELETE SET NULL
    );
  `);

  try {
    const fastagCols = db.prepare('PRAGMA table_info(fastag_transactions)').all().map(c => c.name);
    if (!fastagCols.includes('description')) {
      db.exec('ALTER TABLE fastag_transactions ADD COLUMN description TEXT');
    }
    db.exec(`
      UPDATE fastag_transactions 
      SET vehicle_id = (
        SELECT id FROM vehicles 
        WHERE LOWER(TRIM(REPLACE(REPLACE(vehicles.registration_no, '-', ''), ' ', ''))) = LOWER(TRIM(REPLACE(REPLACE(fastag_transactions.vehicle_registration_no, '-', ''), ' ', '')))
        ORDER BY id DESC LIMIT 1
      ) 
      WHERE vehicle_id IS NULL AND vehicle_registration_no IS NOT NULL;
    `);
  } catch (e) {}

  // 8. User Logins Activity table
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_logins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      email TEXT NOT NULL,
      user_name TEXT,
      role TEXT NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      device_type TEXT,
      login_status TEXT DEFAULT 'SUCCESS',
      login_time DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
    );
  `);

  // 9. Vehicle Allocations Tracking table (Admin -> User/Driver -> Vehicle -> Route Flow)
  db.exec(`
    CREATE TABLE IF NOT EXISTS vehicle_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      allocated_by INTEGER,
      route_id INTEGER,
      allocation_status TEXT DEFAULT 'ACTIVE',
      notes TEXT,
      allocated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (allocated_by) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (route_id) REFERENCES routes(id) ON DELETE SET NULL
    );
  `);

  // Deduplicate users in SQLite if any duplicates exist
  try {
    const dupEmails = db.prepare('SELECT email FROM users GROUP BY email HAVING count(*) > 1').all();
    for (const d of dupEmails) {
      const userRows = db.prepare('SELECT id FROM users WHERE email = ? ORDER BY id ASC').all(d.email);
      const primaryId = userRows[0].id;
      for (let i = 1; i < userRows.length; i++) {
        const dupId = userRows[i].id;
        db.prepare('UPDATE vehicles SET assigned_user_id = ? WHERE assigned_user_id = ?').run(primaryId, dupId);
        db.prepare('UPDATE vehicle_allocations SET user_id = ? WHERE user_id = ?').run(primaryId, dupId);
        db.prepare('DELETE FROM users WHERE id = ?').run(dupId);
      }
    }
  } catch (e) {}

  // High performance database indexes
  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);
      CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone);
      CREATE INDEX IF NOT EXISTS idx_vehicles_reg ON vehicles(registration_no);
      CREATE INDEX IF NOT EXISTS idx_vehicles_assigned_user ON vehicles(assigned_user_id);
      CREATE INDEX IF NOT EXISTS idx_fastag_vehicle_id ON fastag_transactions(vehicle_id);
      CREATE INDEX IF NOT EXISTS idx_fastag_reg ON fastag_transactions(vehicle_registration_no);
      CREATE INDEX IF NOT EXISTS idx_fastag_crossing_time ON fastag_transactions(crossing_time);
      CREATE INDEX IF NOT EXISTS idx_routes_vehicle_id ON routes(vehicle_id, is_active, id);
      CREATE INDEX IF NOT EXISTS idx_routes_reg ON routes(vehicle_registration_no);
      CREATE INDEX IF NOT EXISTS idx_tolls_route_id ON manual_toll_gates(route_id);
      CREATE INDEX IF NOT EXISTS idx_stoppages_route_id ON stoppages(route_id);
      CREATE INDEX IF NOT EXISTS idx_alloc_user_veh ON vehicle_allocations(user_id, vehicle_id);
      CREATE INDEX IF NOT EXISTS idx_alloc_veh ON vehicle_allocations(vehicle_id);
    `);
    try {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_fastag_clean_reg ON fastag_transactions(UPPER(REPLACE(REPLACE(TRIM(COALESCE(vehicle_registration_no, '')), '-', ''), ' ', '')));
        CREATE INDEX IF NOT EXISTS idx_vehicles_clean_reg ON vehicles(UPPER(REPLACE(REPLACE(TRIM(COALESCE(registration_no, '')), '-', ''), ' ', '')));
        CREATE INDEX IF NOT EXISTS idx_routes_lower_reg ON routes(LOWER(TRIM(COALESCE(vehicle_registration_no, ''))));
      `);
    } catch (idxErr) { }
  } catch (e) {}

  // Strict Security Rule: Ensure Admin accounts never have mobile numbers so they can NEVER be accessed via OTP
  try {
    db.exec("UPDATE users SET phone = NULL WHERE role = 'admin'");
  } catch (e) {}

  seedData();
  seedVehicleAllocations();
  seedFastagTransactions();
}

function seedVehicleAllocations() {
  const count = db.prepare('SELECT COUNT(*) as count FROM vehicle_allocations').get().count;
  if (count > 0) return;

  const assignedVehicles = db.prepare(`
    SELECT v.id as vehicle_id, v.assigned_user_id as user_id, r.id as route_id
    FROM vehicles v
    LEFT JOIN routes r ON r.vehicle_id = v.id AND r.is_active = 1
    WHERE v.assigned_user_id IS NOT NULL
  `).all();

  if (assignedVehicles.length === 0) return;

  const insertAlloc = db.prepare(`
    INSERT INTO vehicle_allocations (vehicle_id, user_id, allocated_by, route_id, allocation_status, notes)
    VALUES (?, ?, 1, ?, 'ACTIVE', 'Initial fleet allocation to commercial driver')
  `);

  for (const item of assignedVehicles) {
    insertAlloc.run(item.vehicle_id, item.user_id, item.route_id || null);
  }
}

function seedData() {
  // Only ensure Super Admin exists if no admin account is present
  const adminExists = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'").get().count;
  if (adminExists === 0) {
    console.log('[Database] Creating Super Admin account...');
    const passwordHash = bcrypt.hashSync('admin123', 10);
    const insertUser = db.prepare(`
      INSERT INTO users (name, email, password, phone, role, status, avatar_color)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insertUser.run('Super Admin', 'admin@gpstrackx.com', passwordHash, null, 'admin', 'active', '#EF4444');
  }

  // Ensure default Google Maps and system settings exist
  const insertSetting = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  insertSetting.run('google_maps_api_key', 'AIzaSyAGLhFvC7LKYMreuva23KCxbhhrGn2rvFc');
  insertSetting.run('fleet_company_name', 'GpsTrackX Logistics Fleet');
  insertSetting.run('speed_alert_threshold', '80');
}

function seedFastagTransactions() {
  // Clean real-time flow: only genuine user transactions are recorded
}

function healAndLinkRoutes() {
  try {
    // 1. Populate missing vehicle_registration_no from vehicles table
    db.exec(`
      UPDATE routes SET vehicle_registration_no = (
        SELECT v.registration_no FROM vehicles v WHERE v.id = routes.vehicle_id
      )
      WHERE (vehicle_registration_no IS NULL OR vehicle_registration_no = '')
        AND vehicle_id IS NOT NULL 
        AND vehicle_id IN (SELECT id FROM vehicles);
    `);

    // 2. Re-link any orphaned vehicle_id using vehicle_registration_no
    db.exec(`
      UPDATE routes SET vehicle_id = (
        SELECT v.id FROM vehicles v 
        WHERE LOWER(TRIM(v.registration_no)) = LOWER(TRIM(routes.vehicle_registration_no))
        ORDER BY v.id DESC LIMIT 1
      )
      WHERE vehicle_registration_no IS NOT NULL 
        AND (vehicle_id IS NULL OR vehicle_id NOT IN (SELECT id FROM vehicles));
    `);

    // 3. Heal broken assigned_user_id and vehicle_allocations foreign keys so route saves never throw FOREIGN KEY constraint failed
    try {
      db.exec(`
        UPDATE vehicles
        SET assigned_user_id = (
          SELECT u.id FROM users u
          WHERE vehicles.owner_name IS NOT NULL
            AND (LOWER(TRIM(u.name)) = LOWER(TRIM(vehicles.owner_name)) OR LOWER(TRIM(u.company_name)) = LOWER(TRIM(vehicles.owner_name)))
          LIMIT 1
        )
        WHERE assigned_user_id IS NOT NULL
          AND assigned_user_id NOT IN (SELECT id FROM users);

        DELETE FROM vehicle_allocations
        WHERE vehicle_id NOT IN (SELECT id FROM vehicles)
           OR user_id NOT IN (SELECT id FROM users);

        UPDATE vehicle_allocations
        SET allocated_by = NULL
        WHERE allocated_by IS NOT NULL
          AND allocated_by NOT IN (SELECT id FROM users);
      `);
    } catch (fkErr) {
      console.warn('[Database] Foreign key healing warning:', fkErr.message);
    }
  } catch (e) {
    console.warn('[Database] Route healing warning:', e.message);
  }
}

function backupRoutesToFile() {
  try {
    const routes = db.prepare('SELECT * FROM routes').all();
    if (routes && routes.length > 0) {
      fs.writeFileSync(routesBackupPath, JSON.stringify(routes, null, 2), 'utf8');
      console.log(`[Backup] Safely persisted ${routes.length} vehicle routes to routes_backup.json`);
    }
  } catch (err) {
    console.error('[Backup Error]:', err.message);
  }
}

function restoreRoutesFromFile() {
  try {
    if (!fs.existsSync(routesBackupPath)) return;
    const raw = fs.readFileSync(routesBackupPath, 'utf8');
    const backupRoutes = JSON.parse(raw);
    if (!Array.isArray(backupRoutes) || backupRoutes.length === 0) return;

    const existingIds = new Set(db.prepare('SELECT id FROM routes').all().map(r => r.id));
    const insertRoute = db.prepare(`
      INSERT OR IGNORE INTO routes (
        id, vehicle_id, route_name, start_location_name, start_address, start_lat, start_lng,
        end_location_name, end_address, end_lat, end_lng, total_distance_km, estimated_travel_time_min,
        overview_polyline, route_color, waypoints_json, toll_gates_json, alternative_routes_json,
        trip_date, end_trip_date, start_trip_time, end_trip_time, is_active,
        total_toll_fee, stoppages_count, toll_gates_count, vehicle_registration_no, operational_status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let restored = 0;
    const restoreTx = db.transaction((rows) => {
      for (const r of rows) {
        if (!existingIds.has(r.id)) {
          let regNo = r.vehicle_registration_no ? r.vehicle_registration_no.trim().toUpperCase() : null;
          let vId = r.vehicle_id;
          if (!vId && regNo) {
            const vRow = db.prepare('SELECT id FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM(?)) ORDER BY id DESC LIMIT 1').get(regNo);
            if (vRow) vId = vRow.id;
          }
          insertRoute.run(
            r.id, vId || null, r.route_name, r.start_location_name, r.start_address || '', r.start_lat, r.start_lng,
            r.end_location_name, r.end_address || '', r.end_lat, r.end_lng, r.total_distance_km, r.estimated_travel_time_min,
            r.overview_polyline || '', r.route_color || '#E60012', r.waypoints_json || '[]', r.toll_gates_json || '[]',
            r.alternative_routes_json || '[]', r.trip_date || null, r.end_trip_date || r.trip_date || null, r.start_trip_time || null, r.end_trip_time || null,
            r.is_active !== undefined ? r.is_active : 1,
            Number(r.total_toll_fee) || 0, Number(r.stoppages_count) || 0, Number(r.toll_gates_count) || 0, regNo || null,
            r.operational_status || 'stop',
            r.created_at || new Date().toISOString(), r.updated_at || new Date().toISOString()
          );
          existingIds.add(r.id);
          restored++;
        }
      }
    });
    restoreTx(backupRoutes);
    if (restored > 0) {
      console.log(`[Backup] Safely restored ${restored} missing routes from routes_backup.json`);
    }
  } catch (err) {
    console.error('[Restore Error]:', err.message);
  }
}

function cleanupDuplicateFastagTransactions() {
  try {
    // 1. Remove known foreign interleaved batches accidentally attached to MP50ZJ0451 / MP15ZF9199
    const foreignBatchTxns = [
      // MP50ZJ0451 foreign batch (72 rows incl. 923963559 BAKORI closing balance 2055)
      '923849516','923963559','924131263','924176270','924211518','924247027','924325053','924413825',
      '924522706','924630085','924781703','924829711','924871236','924908614','924978697','925067936',
      '925161230','925257186','925396078','925435931','925466944','925530019','925674391','925794000',
      '926002133','926122341','926292980','926345911','926383167','926434561','926576597','926670976',
      '927307400','927438244','927631847','927682417','927722693','927754464','927821744','927903041',
      '928020972','928116933','928261069','928296234','928334754','928380075','928527717','928642186',
      '931417780','931558551','931760076','931820543','931855741','931917414','932071598','932175788',
      '932387221','932483765','932621018','932663345','932697208','932758418','932904188','933014919',
      '933454761','933617490','933845707','933919852','933966184','934024586','934137654','934248853',
      // MP15ZF9199 foreign batch (80 rows)
      '927761674','927906108','928116920','928175337','928207203','928261868','928396895','928497348',
      '931460132','931622798','931857378','931925717','931969276','931995445','932058048','932113648',
      '932253362','932372042','932541059','932592827','932631797','932666839','932736922','932826629',
      '932940571','933079843','933284617','933339606','933380294','933419534','933568110','933676973',
      '934029379','934177758','934390575','934453948','934498817','934539005','934621696','934710003',
      '934862476','934988272','935173973','935222978','935264127','935302439','935373931','935436999',
      '935556321','935652067','935789068','935830255','935865442','935900484','935982252','936070085',
      '936244547','936353368','936513344','936556335','936591038','936624678','936697565','936786337',
      '936957205','937081910','937264151','937314389','937348873','937388119','937524548','937636681',
      '939895220','939989134','940132167','940164815','940195660','940239576','940371800','940463843'
    ];
    try {
      const delForeign = db.prepare('DELETE FROM fastag_transactions WHERE transaction_id = ?');
      const delForeignTx = db.transaction((list) => {
        let removed = 0;
        for (const t of list) removed += delForeign.run(t).changes;
        return removed;
      });
      const removedForeign = delForeignTx(foreignBatchTxns);
      if (removedForeign > 0) {
        console.log(`[Database] Removed ${removedForeign} mismatched foreign-batch FASTag row(s).`);
      }
    } catch (fe) { }

    // 2. Re-align any fastag_transactions.vehicle_id that points to a different registration_no
    try {
      db.exec(`
        UPDATE fastag_transactions
        SET vehicle_id = (
          SELECT v.id FROM vehicles v
          WHERE UPPER(REPLACE(REPLACE(TRIM(COALESCE(v.registration_no, '')), '-', ''), ' ', '')) = UPPER(REPLACE(REPLACE(TRIM(COALESCE(fastag_transactions.vehicle_registration_no, '')), '-', ''), ' ', ''))
          ORDER BY v.id DESC LIMIT 1
        )
        WHERE TRIM(COALESCE(vehicle_registration_no, '')) != ''
          AND EXISTS (
            SELECT 1 FROM vehicles v
            WHERE UPPER(REPLACE(REPLACE(TRIM(COALESCE(v.registration_no, '')), '-', ''), ' ', '')) = UPPER(REPLACE(REPLACE(TRIM(COALESCE(fastag_transactions.vehicle_registration_no, '')), '-', ''), ' ', ''))
          )
          AND (
            vehicle_id IS NULL
            OR vehicle_id NOT IN (
              SELECT v2.id FROM vehicles v2
              WHERE UPPER(REPLACE(REPLACE(TRIM(COALESCE(v2.registration_no, '')), '-', ''), ' ', '')) = UPPER(REPLACE(REPLACE(TRIM(COALESCE(fastag_transactions.vehicle_registration_no, '')), '-', ''), ' ', ''))
            )
          );
      `);
    } catch (ve) { }

    const allRows = db.prepare(`
      SELECT id, transaction_id, vehicle_id, vehicle_registration_no, route_id, toll_plaza_name, description, amount, crossing_time
      FROM fastag_transactions
      ORDER BY id ASC
    `).all();
    if (!allRows || allRows.length === 0) return;

    const normReg = (r) => String(r || '').replace(/[\s-]/g, '').toUpperCase().trim();
    const normDateTimeParts = (ts) => {
      const s = String(ts || '').trim();
      const ms = s.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}:\d{2})/);
      if (ms) return { dateOnly: ms[1], secondKey: `${ms[1]} ${ms[2]}`, minuteKey: `${ms[1]} ${ms[2].slice(0, 5)}` };
      const mm = s.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2})/);
      if (mm) return { dateOnly: mm[1], secondKey: `${mm[1]} ${mm[2]}:00`, minuteKey: `${mm[1]} ${mm[2]}` };
      const dOnly = s.match(/^(\d{4}-\d{2}-\d{2})/);
      return { dateOnly: dOnly ? dOnly[1] : s.slice(0, 10), secondKey: s.slice(0, 19), minuteKey: s.slice(0, 16) };
    };
    const isFake = (r) => Boolean(r.route_id != null || String(r.transaction_id || '').startsWith('TXN-FTG-'));
    const isGeneratedId = (txnId) => !txnId || txnId.startsWith('TXN-') || txnId.startsWith('IMP-');

    // Identify all (vehicleReg, dateOnly) combinations that have authentic (non-fake) FASTag bills
    const realVehicleDates = new Set();
    for (const r of allRows) {
      if (!isFake(r)) {
        const reg = normReg(r.vehicle_registration_no);
        const { dateOnly } = normDateTimeParts(r.crossing_time);
        if (reg && dateOnly) realVehicleDates.add(`${reg}|${dateOnly}`);
      }
    }

    // Prioritize real rows first, then fake rows, keeping only one per signature
    const sorted = [...allRows].sort((a, b) => {
      const aFake = isFake(a) ? 1 : 0;
      const bFake = isFake(b) ? 1 : 0;
      if (aFake !== bFake) return aFake - bFake;
      const aGen = isGeneratedId(String(a.transaction_id || '')) ? 1 : 0;
      const bGen = isGeneratedId(String(b.transaction_id || '')) ? 1 : 0;
      if (aGen !== bGen) return aGen - bGen;
      return a.id - b.id;
    });

    const seenTxnIds = new Set();
    const seenSecondSigs = new Set();
    const seenMinuteSigs = new Set();
    const idsToDelete = [];

    for (const r of sorted) {
      const reg = normReg(r.vehicle_registration_no);
      const { dateOnly, secondKey, minuteKey } = normDateTimeParts(r.crossing_time);

      if (isFake(r) && reg && dateOnly && realVehicleDates.has(`${reg}|${dateOnly}`)) {
        idsToDelete.push(r.id);
        continue;
      }

      const txnKey = String(r.transaction_id || '').trim().split('.')[0];
      if (txnKey && seenTxnIds.has(txnKey)) {
        idsToDelete.push(r.id);
        continue;
      }

      const cleanPlaza = String(r.description || r.toll_plaza_name || '')
        .toLowerCase()
        .replace(/^fastag toll payment at\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      const amtKey = Math.round(Math.abs(Number(r.amount || 0)) * 100);
      const secondSig = `${reg}|${secondKey}|${amtKey}|${cleanPlaza}`;
      const minuteSig = `${reg}|${minuteKey}|${amtKey}|${cleanPlaza}`;

      // Only collapse identical second-level timestamps OR generated-ID rows colliding on the same minute
      if (reg && secondKey && seenSecondSigs.has(secondSig)) {
        idsToDelete.push(r.id);
        continue;
      }
      if (reg && minuteKey && isGeneratedId(txnKey) && seenMinuteSigs.has(minuteSig)) {
        idsToDelete.push(r.id);
        continue;
      }

      if (txnKey) seenTxnIds.add(txnKey);
      if (reg && secondKey) seenSecondSigs.add(secondSig);
      if (reg && minuteKey) seenMinuteSigs.add(minuteSig);
    }

    if (idsToDelete.length > 0) {
      const delStmt = db.prepare('DELETE FROM fastag_transactions WHERE id = ?');
      const delTx = db.transaction((ids) => {
        for (const id of ids) delStmt.run(id);
      });
      delTx(idsToDelete);
      console.log(`[Database] Cleaned up ${idsToDelete.length} duplicate/fake FASTag transaction row(s).`);
    }
  } catch (e) {
    console.warn('[Database FASTag Cleanup Warning]:', e.message);
  }
}

initializeDatabase();
seedData();
restoreRoutesFromFile();
healAndLinkRoutes();
cleanupDuplicateFastagTransactions();
backupRoutesToFile();

db.backupRoutesToFile = backupRoutesToFile;
db.restoreRoutesFromFile = restoreRoutesFromFile;
db.healAndLinkRoutes = healAndLinkRoutes;
db.cleanupDuplicateFastagTransactions = cleanupDuplicateFastagTransactions;

module.exports = db;
