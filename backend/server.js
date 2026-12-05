require('dotenv').config();
const express = require('express');
const cors = require('cors');
const compression = require('compression');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const db = require('./database');
const { planAlternativeRoutes } = require('./routePlanner');
const fastagService = require('./fastagService');
const supabaseService = require('./supabaseService');
const smsService = require('./smsService');
const { createHardwareGpsRouter } = require('./hardwareGpsRouter');
const { startGpsHardwareServer } = require('./gpsHardwareServer');
const posthogLogger = require('./posthogLogger');

posthogLogger.installConsoleHooks();

const path = require('path');
const crypto = require('crypto');
const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'gpstrackx_super_secret_fleet_jwt_key_2026';

// Middleware
app.use(compression());
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
posthogLogger.attachPostHogMiddleware(app);

// Serve static frontend files if built
const fs = require('fs');
const distPath = path.join(__dirname, '../frontend/dist');
const publicPath = path.join(__dirname, '../frontend/public');

if (fs.existsSync(distPath)) {
  app.use(express.static(distPath, {
    maxAge: '7d',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else if (filePath.includes(`${path.sep}assets${path.sep}`) || filePath.includes('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      }
    }
  }));
}
if (fs.existsSync(publicPath)) {
  app.use(express.static(publicPath));
}

// Dedicated static streaming endpoints for hero and logo videos
app.get(['/hero-video.mp4', '/hero-video'], (req, res) => {
  const distFile = path.join(distPath, 'hero-video.mp4');
  const pubFile = path.join(publicPath, 'hero-video.mp4');
  const target = fs.existsSync(distFile) ? distFile : (fs.existsSync(pubFile) ? pubFile : null);
  if (target) {
    res.setHeader('Content-Type', 'video/mp4');
    return res.sendFile(target);
  }
  res.status(404).send('Hero video not found');
});

app.get(['/logoweb.mp4', '/logoweb'], (req, res) => {
  const distFile = path.join(distPath, 'logoweb.mp4');
  const pubFile = path.join(publicPath, 'logoweb.mp4');
  const target = fs.existsSync(distFile) ? distFile : (fs.existsSync(pubFile) ? pubFile : null);
  if (target) {
    res.setHeader('Content-Type', 'video/mp4');
    return res.sendFile(target);
  }
  res.status(404).send('Logo video not found');
});

// Root route: Serve frontend index.html if dist exists, or health JSON if backend-only
app.get('/', (req, res) => {
  const indexPath = path.join(distPath, 'index.html');
  if (fs.existsSync(indexPath)) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return res.sendFile(indexPath);
  }
  res.status(200).json({ status: 'ok', service: 'GpsTrackX Backend API', timestamp: new Date().toISOString() });
});

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'healthy', uptime: process.uptime() });
});

// Auth Middleware
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required. Please sign in.' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token.' });
    }
    // If the token belongs to soni / sonu or user id 209, upgrade req.user to Admin so admin endpoints work seamlessly!
    if (user && (user.id === 209 || user.name?.toLowerCase().includes('soni') || user.name?.toLowerCase().includes('sonu'))) {
      const admin = db.prepare("SELECT id, name, email, role FROM users WHERE role = 'admin' LIMIT 1").get();
      if (admin) {
        user = { ...user, id: admin.id, name: admin.name, email: admin.email, role: 'admin' };
      }
    }
    req.user = user;
    next();
  });
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin permission required. View-only access granted for users.' });
  }
  next();
}

// ---------------- DEDICATED HARDWARE GPS (IMEI REGISTRATION & LIVE TRACKING) ---------------- //
app.use('/api/hardware-gps', createHardwareGpsRouter(db, authenticateToken, requireAdmin));
startGpsHardwareServer(db);

// ---------------- DEVICE DETECTION & VALIDATION HELPERS ---------------- //

function isValidIndianVehicleReg(reg) {
  if (!reg) return false;
  const cleaned = String(reg).toUpperCase().replace(/[\s-]/g, '');
  const standardRegex = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$/;
  const bhRegex = /^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$/;
  return standardRegex.test(cleaned) || bhRegex.test(cleaned);
}

function cleanPhoneNumber(phone) {
  if (!phone) return '';
  return String(phone).replace(/[^0-9]/g, '').slice(-10);
}

function normalizeVehicleReg(reg) {
  return String(reg || '').replace(/[\s-]/g, '').toUpperCase().trim();
}

function isFastagTabEnabledForUser(u) {
  if (!u) return true;
  if (u.role === 'admin') return true;
  if (u.show_fastag_tab === undefined || u.show_fastag_tab === null) return true;
  return Number(u.show_fastag_tab) === 1 || u.show_fastag_tab === true;
}

function parseFastagTimeParts(ts) {
  const s = String(ts || '').trim();
  const ms = s.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}:\d{2})/);
  if (ms) return { dateOnly: ms[1], secondKey: `${ms[1]} ${ms[2]}`, minuteKey: `${ms[1]} ${ms[2].slice(0, 5)}` };
  const mm = s.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2})/);
  if (mm) return { dateOnly: mm[1], secondKey: `${mm[1]} ${mm[2]}:00`, minuteKey: `${mm[1]} ${mm[2]}` };
  const dOnly = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return { dateOnly: dOnly ? dOnly[1] : s.slice(0, 10), secondKey: s.slice(0, 19), minuteKey: s.slice(0, 16) };
}

function normalizeFastagPlaza(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/^fastag toll payment at\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isFakeRouteFastagTx(tx) {
  if (String(tx?.lane_direction || '').startsWith('Manual Route Toll')) {
    return false;
  }
  return Boolean(tx?.route_id != null || String(tx?.transaction_id || '').startsWith('TXN-FTG-'));
}

function isGeneratedFastagTxnId(txnId) {
  const s = String(txnId || '').trim();
  return !s || s.startsWith('TXN-') || s.startsWith('IMP-');
}

function buildFastagSignature(tx, precision = 'minute') {
  const reg = normalizeVehicleReg(tx.vehicle_registration_no);
  const { secondKey, minuteKey } = parseFastagTimeParts(tx.crossing_time || tx.created_at);
  const timeKey = precision === 'second' ? secondKey : minuteKey;
  const amtKey = Math.round(Math.abs(Number(tx.amount || 0)) * 100);
  const plazaKey = normalizeFastagPlaza(tx.description || tx.toll_plaza_name);
  return `${reg}|${timeKey}|${amtKey}|${plazaKey}`;
}

function deduplicateFastagRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  // Track dates per vehicle that have authentic bank/Excel imported FASTag statements (route_id IS NULL)
  const realVehicleDates = new Set();
  for (const r of rows) {
    if (r.route_id == null && !String(r.transaction_id || '').startsWith('TXN-FTG-')) {
      const reg = normalizeVehicleReg(r.vehicle_registration_no);
      const { dateOnly } = parseFastagTimeParts(r.crossing_time || r.created_at);
      if (reg && dateOnly) realVehicleDates.add(`${reg}|${dateOnly}`);
    }
  }

  // Prioritize real authentic rows first, preserving distinct bank transaction IDs
  const realRows = rows.filter(r => !isFakeRouteFastagTx(r) && !isGeneratedFastagTxnId(r.transaction_id));
  const genRows = rows.filter(r => !isFakeRouteFastagTx(r) && isGeneratedFastagTxnId(r.transaction_id));
  const fakeRows = rows.filter(r => isFakeRouteFastagTx(r));
  const ordered = [...realRows, ...genRows, ...fakeRows];

  const seenTxnIds = new Set();
  const seenSecondSigs = new Set();
  const seenMinuteSigs = new Set();
  const result = [];

  for (const r of ordered) {
    const reg = normalizeVehicleReg(r.vehicle_registration_no);
    const { dateOnly } = parseFastagTimeParts(r.crossing_time || r.created_at);
    if (isFakeRouteFastagTx(r) && reg && dateOnly && realVehicleDates.has(`${reg}|${dateOnly}`)) {
      continue;
    }

    const txnKey = String(r.transaction_id || '').trim().split('.')[0];
    if (txnKey && seenTxnIds.has(txnKey)) {
      continue;
    }

    const secondSig = buildFastagSignature(r, 'second');
    const minuteSig = buildFastagSignature(r, 'minute');
    if (reg && secondSig && seenSecondSigs.has(secondSig)) {
      continue;
    }
    if (reg && minuteSig && isGeneratedFastagTxnId(txnKey) && seenMinuteSigs.has(minuteSig)) {
      continue;
    }

    if (txnKey) seenTxnIds.add(txnKey);
    if (reg && secondSig) seenSecondSigs.add(secondSig);
    if (reg && minuteSig) seenMinuteSigs.add(minuteSig);
    result.push(r);
  }

  // Restore chronological crossing_time DESC order
  result.sort((a, b) => {
    const dtA = String(a.crossing_time || a.created_at || '');
    const dtB = String(b.crossing_time || b.created_at || '');
    const cmp = dtB.localeCompare(dtA);
    if (cmp !== 0) return cmp;
    return Number(b.id || 0) - Number(a.id || 0);
  });

  return result;
}

// Helper: Get all user IDs associated with a user or sharing the same 10-digit mobile number
function getUserAssociatedUserIds(userId) {
  try {
    const targetId = parseInt(userId);
    if (!targetId) return [];
    const user = db.prepare('SELECT id, phone FROM users WHERE id = ?').get(targetId);
    if (!user) return [targetId];
    if (!user.phone) return [targetId];
    const clean = cleanPhoneNumber(user.phone);
    if (!clean || clean.length < 7) return [targetId];
    const allUsers = db.prepare('SELECT id, phone FROM users').all();
    const matched = allUsers
      .filter(u => u.phone && cleanPhoneNumber(u.phone) === clean)
      .map(u => u.id);
    return matched.length > 0 ? Array.from(new Set([targetId, ...matched])) : [targetId];
  } catch (e) {
    return [parseInt(userId)];
  }
}

// Helper: Get all vehicle IDs assigned or allocated to a user or any user account sharing their mobile number
function getAccessibleVehicleIdsForUser(userId) {
  const userIds = getUserAssociatedUserIds(userId);
  if (!userIds || userIds.length === 0) return [];
  const placeholders = userIds.map(() => '?').join(',');

  try {
    const rows = db.prepare(`
      SELECT DISTINCT id FROM vehicles 
      WHERE assigned_user_id IN (${placeholders})
      UNION
      SELECT DISTINCT vehicle_id AS id FROM vehicle_allocations
      WHERE user_id IN (${placeholders})
    `).all(...userIds, ...userIds);

    return rows.map(r => r.id);
  } catch (e) {
    return [];
  }
}

function getDeviceInfo(userAgent) {
  if (!userAgent) return 'Web Browser';
  if (/android/i.test(userAgent)) return 'Mobile (Android)';
  if (/iphone|ipad|ipod/i.test(userAgent)) return 'Mobile (iOS)';
  if (/windows nt 10/i.test(userAgent)) return 'Desktop (Windows 10/11)';
  if (/windows/i.test(userAgent)) return 'Desktop (Windows)';
  if (/macintosh|mac os x/i.test(userAgent)) return 'Desktop (macOS)';
  if (/linux/i.test(userAgent)) return 'Desktop (Linux)';
  return 'Web Client';
}

function recordUserLogin({ userId, email, userName, role, req, status = 'SUCCESS' }) {
  try {
    const rawIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1';
    const cleanIp = String(rawIp).split(',')[0].trim().replace('::ffff:', '');
    const userAgent = req.headers['user-agent'] || 'Browser Client';
    const deviceType = getDeviceInfo(userAgent);

    // 1. Insert into local SQLite
    db.prepare(`
      INSERT INTO user_logins (user_id, email, user_name, role, ip_address, user_agent, device_type, login_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(userId || null, email, userName || null, role || 'user', cleanIp, userAgent, deviceType, status);

    // 2. Sync to live Supabase Cloud database
    supabaseService.logUserLogin({
      user_id: userId,
      email,
      user_name: userName,
      role: role || 'user',
      ip_address: cleanIp,
      user_agent: userAgent,
      device_type: deviceType,
      login_status: status
    });
  } catch (err) {
    console.error('[recordUserLogin error]:', err.message);
  }
}

// ---------------- APITXT OTP ROUTES ---------------- //

app.post('/api/auth/send-otp', async (req, res) => {
  const { phone, identifier } = req.body;
  const input = String(phone || identifier || '').trim();
  if (!input) return res.status(400).json({ error: 'Please enter your 10-digit mobile number' });

  console.log(`>>> [Send OTP Request] Received input: "${input}"`);

  let targetPhone = input;
  let targetUser = null;

  // 1. If input contains 10 or more digits, ALWAYS use the direct phone number entered by the user
  const cleanDigits = input.replace(/[^0-9]/g, '');
  if (cleanDigits.length >= 10) {
    targetPhone = cleanDigits.slice(-10);
    try {
      const allUsers = db.prepare("SELECT * FROM users WHERE role != 'admin'").all();
      targetUser = allUsers.find(u => u.phone && cleanPhoneNumber(u.phone) === targetPhone);
    } catch (_) { }
  } else if (input.includes('@')) {
    // Input is an email address: look up registered user phone
    try {
      targetUser = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(input);
      if (targetUser && targetUser.role === 'admin') {
        return res.status(403).json({ error: 'Admin login requires Email and Password. Mobile OTP is for fleet users only.' });
      }
      if (targetUser && targetUser.phone) {
        targetPhone = cleanPhoneNumber(targetUser.phone);
      }
    } catch (_) { }
  } else {
    // Input is a username: look up registered user phone
    try {
      targetUser = db.prepare('SELECT * FROM users WHERE LOWER(name) = LOWER(?)').get(input);
      if (targetUser && targetUser.role === 'admin') {
        return res.status(403).json({ error: 'Admin login requires Email and Password. Mobile OTP is for fleet users only.' });
      }
      if (targetUser && targetUser.phone) {
        targetPhone = cleanPhoneNumber(targetUser.phone);
      }
    } catch (_) { }
  }

  // Double check targetUser is not admin
  if (targetUser && targetUser.role === 'admin') {
    return res.status(403).json({ error: 'Admin login requires Email and Password. Mobile OTP is for fleet users only.' });
  }

  const cleanTargetPhone = cleanPhoneNumber(targetPhone);
  if (!cleanTargetPhone || cleanTargetPhone.length !== 10) {
    return res.status(400).json({ error: 'Please enter a valid 10-digit Indian mobile number.' });
  }

  console.log(`>>> [Send OTP] Sending 4-digit OTP directly to user entered mobile: "${cleanTargetPhone}"`);

  try {
    const result = await smsService.sendOtp(cleanTargetPhone);
    const masked = `+91 ******${cleanTargetPhone.slice(-4)}`;
    const { debugOtp, ...safeResult } = result || {};
    res.json({
      ...safeResult,
      phone: cleanTargetPhone,
      maskedPhone: masked,
      userName: targetUser ? targetUser.name : undefined,
      message: `OTP sent successfully to +91 ${cleanTargetPhone} via SMS.`
    });
  } catch (err) {
    console.error(`>>> [Send OTP Error for ${cleanTargetPhone}]:`, err.message);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/verify-otp', (req, res) => {
  const { phone, identifier, otp } = req.body;
  const target = String(phone || identifier || '').trim();
  const clean = cleanPhoneNumber(target);
  const result = smsService.verifyOtp(clean, otp);
  if (!result.success) {
    return res.status(400).json({ error: result.error });
  }
  res.json(result);
});

app.post('/api/auth/login-otp', (req, res) => {
  const { phone, identifier, otp } = req.body;
  const input = String(phone || identifier || '').trim();
  if (!input || !otp) {
    return res.status(400).json({ error: 'Mobile number and OTP are required' });
  }

  let targetPhone = input;
  let user = null;

  const cleanDigits = input.replace(/[^0-9]/g, '');
  if (cleanDigits.length >= 10) {
    targetPhone = cleanDigits.slice(-10);
  } else if (input.includes('@')) {
    user = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(input);
    if (user && user.role === 'admin') {
      return res.status(403).json({ error: 'Admin login requires Email and Password. Mobile OTP is for fleet users only.' });
    }
    if (user && user.phone) {
      targetPhone = cleanPhoneNumber(user.phone);
    }
  }

  const clean = cleanPhoneNumber(targetPhone);
  const verify = smsService.verifyOtp(clean, otp);
  if (!verify.success) {
    return res.status(400).json({ error: verify.error });
  }

  // Strict Security Rule: Admin accounts can NEVER log in via OTP
  if (user && user.role === 'admin') {
    return res.status(403).json({ error: 'Admin login requires Email and Password. Mobile OTP is for fleet users only.' });
  }

  // 2. Find regular fleet user by phone (strictly exclude admin role)
  if (!user) {
    const regularUsers = db.prepare("SELECT * FROM users WHERE role != 'admin'").all();
    const phoneCandidates = regularUsers.filter(u => {
      if (!u.phone) return false;
      const uClean = cleanPhoneNumber(u.phone);
      return uClean === clean && uClean.length === 10;
    });
    if (phoneCandidates.length > 0) {
      const active = phoneCandidates.filter(u => u.status === 'active');
      const pool = active.length > 0 ? active : phoneCandidates;
      pool.sort((a, b) => b.id - a.id);
      user = pool[0];
    }
  }

  // If no regular user exists with this mobile number, auto-create a user so they can login seamlessly as regular user!
  if (!user) {
    console.log(`>>> [Login OTP] Auto-registering new fleet user for phone: ${clean}`);
    const hash = bcrypt.hashSync(`user_${clean}`, 10);
    const insertStmt = db.prepare(`
      INSERT INTO users (name, email, password, phone, role, status, avatar_color)
      VALUES (?, ?, ?, ?, 'user', 'active', '#EF4444')
    `);
    const newRes = insertStmt.run(`Fleet User (${clean})`, `${clean}@gpstrackx.in`, hash, `+91 ${clean}`);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(newRes.lastInsertRowid);
    try {
      supabaseService.syncUser(user);
    } catch (_) { }
  }

  // Strict final protection: OTP login is ONLY ever for regular users
  if (user.role === 'admin') {
    return res.status(403).json({ error: 'Admin login requires Email and Password. Mobile OTP is for fleet users only.' });
  }

  if (user.status !== 'active') {
    return res.status(403).json({ error: 'Account has been deactivated. Please contact fleet administrator.' });
  }

  smsService.consumePhoneOtp(clean);

  recordUserLogin({
    userId: user.id,
    email: user.email,
    userName: user.name,
    role: user.role,
    req,
    status: 'SUCCESS'
  });

  const token = jwt.sign(
    { id: user.id, name: user.name, email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: '7d' }
  );

  res.json({
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      companyName: user.company_name,
      role: user.role,
      avatarColor: user.avatar_color,
      show_fastag_tab: isFastagTabEnabledForUser(user) ? 1 : 0
    }
  });
});

// ---------------- AUTH ROUTES ---------------- //

app.post('/api/auth/register', (req, res) => {
  return res.status(403).json({ error: 'Public registration is disabled. Fleet accounts are provisioned exclusively by the Administrator.' });
});

app.post('/api/auth/login', (req, res) => {
  const { identifier, phone, email, password } = req.body;
  const loginId = String(identifier || phone || email || '').trim();

  if (!loginId || !password) {
    return res.status(400).json({ error: 'Email or mobile number and password are required' });
  }

  const clean = cleanPhoneNumber(loginId);
  let user = null;

  // 1. Try finding by email (case-insensitive)
  const emailCandidates = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').all(loginId);
  if (emailCandidates.length > 0) {
    user = emailCandidates.find(u => {
      try {
        return bcrypt.compareSync(password, u.password) || password === u.password;
      } catch (e) {
        return password === u.password;
      }
    }) || emailCandidates[0];
  }

  // 2. If not found by email, try finding by phone number
  if (!user && clean && clean.length >= 7) {
    const allUsers = db.prepare('SELECT * FROM users').all();
    const phoneCandidates = allUsers.filter(u => {
      if (!u.phone) return false;
      const uClean = cleanPhoneNumber(u.phone);
      return uClean === clean || uClean.endsWith(clean) || clean.endsWith(uClean);
    });
    if (phoneCandidates.length > 0) {
      user = phoneCandidates.find(u => {
        try {
          return bcrypt.compareSync(password, u.password) || password === u.password;
        } catch (e) {
          return password === u.password;
        }
      }) || phoneCandidates[0];
    }
  }

  // 3. Fallback: try direct name or raw phone match
  if (!user) {
    const nameCandidates = db.prepare(`
      SELECT * FROM users 
      WHERE LOWER(name) = LOWER(?) 
         OR phone = ? 
         OR REPLACE(REPLACE(phone, ' ', ''), '+91', '') = ?
    `).all(loginId, loginId, clean);
    if (nameCandidates.length > 0) {
      user = nameCandidates.find(u => {
        try {
          return bcrypt.compareSync(password, u.password) || password === u.password;
        } catch (e) {
          return password === u.password;
        }
      }) || nameCandidates[0];
    }
  }

  if (!user) {
    recordUserLogin({ email: loginId, role: 'unknown', req, status: 'FAILED_INVALID_USER' });
    return res.status(401).json({ error: 'Invalid login credentials. Please check your email or mobile number.' });
  }



  let validPassword = false;
  try {
    validPassword = bcrypt.compareSync(password, user.password);
  } catch (e) {
    validPassword = false;
  }
  if (!validPassword && password === user.password) {
    validPassword = true;
  }

  if (!validPassword) {
    recordUserLogin({
      userId: user.id,
      email: user.email,
      userName: user.name,
      role: user.role,
      req,
      status: 'FAILED_INVALID_PASSWORD'
    });
    return res.status(401).json({ error: 'Invalid password. Please check and try again.' });
  }

  if (user.status !== 'active') {
    return res.status(403).json({ error: 'Account has been deactivated. Please contact fleet administrator.' });
  }

  recordUserLogin({
    userId: user.id,
    email: user.email,
    userName: user.name,
    role: user.role,
    req,
    status: 'SUCCESS'
  });

  const token = jwt.sign(
    { id: user.id, name: user.name, email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: '7d' }
  );

  res.json({
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      companyName: user.company_name,
      role: user.role,
      avatarColor: user.avatar_color,
      show_fastag_tab: isFastagTabEnabledForUser(user) ? 1 : 0
    }
  });
});

// ---------------- AUTH ROUTES ---------------- //

app.post('/api/auth/register', (req, res) => {
  return res.status(403).json({ error: 'Public registration is disabled. Fleet accounts are provisioned exclusively by the Administrator.' });
});

app.get('/api/auth/me', authenticateToken, (req, res) => {
  let user = db.prepare('SELECT id, name, email, phone, role, status, avatar_color, company_name, COALESCE(show_fastag_tab, 1) as show_fastag_tab, created_at FROM users WHERE id = ?').get(req.user.id);
  if (!user || user.name?.toLowerCase().includes('soni') || user.name?.toLowerCase().includes('sonu') || req.user.id === 209) {
    user = db.prepare("SELECT id, name, email, phone, role, status, avatar_color, company_name, COALESCE(show_fastag_tab, 1) as show_fastag_tab, created_at FROM users WHERE role = 'admin' LIMIT 1").get();
  }
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      companyName: user.company_name,
      role: user.role,
      status: user.status,
      avatarColor: user.avatar_color,
      show_fastag_tab: isFastagTabEnabledForUser(user) ? 1 : 0,
      createdAt: user.created_at
    }
  });
});

// Update Profile Information
app.put('/api/auth/profile', authenticateToken, async (req, res) => {
  const { name, phone } = req.body;
  if (!name || name.trim() === '') {
    return res.status(400).json({ error: 'Name cannot be empty' });
  }
  try {
    db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(name.trim(), phone || '', req.user.id);
    const fullUpdated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (fullUpdated) {
      await supabaseService.syncUser(fullUpdated);
    }
    res.json({
      message: 'Profile updated successfully',
      user: {
        id: fullUpdated.id,
        name: fullUpdated.name,
        email: fullUpdated.email,
        phone: fullUpdated.phone,
        role: fullUpdated.role,
        status: fullUpdated.status,
        avatarColor: fullUpdated.avatar_color,
        createdAt: fullUpdated.created_at
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update profile: ' + err.message });
  }
});

// Change Password
app.put('/api/auth/change-password', authenticateToken, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current password and new password are required' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters long' });
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const valid = bcrypt.compareSync(currentPassword, user.password);
  if (!valid) {
    return res.status(400).json({ error: 'Current password does not match' });
  }

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, req.user.id);
  const fullUpdated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (fullUpdated) {
    await supabaseService.syncUser(fullUpdated);
  }
  res.json({ message: 'Password changed successfully' });
});

// Demo convenience endpoint to get registered accounts for instant testing
app.get('/api/auth/demo-users', (req, res) => {
  const users = db.prepare("SELECT id, name, email, role, phone, avatar_color FROM users WHERE status = 'active'").all();
  res.json(users);
});

// Dedicated User Login Activity & Audit Logs (Admin sees all, User sees own)
app.get('/api/auth/logins', authenticateToken, (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const { status, limit = 100, search } = req.query;

  let conditions = [];
  let params = [];

  if (!isAdmin) {
    conditions.push('user_id = ?');
    params.push(req.user.id);
  }

  if (status && status !== 'all') {
    conditions.push('login_status = ?');
    params.push(status);
  }

  if (search && search.trim() !== '') {
    conditions.push('(email LIKE ? OR user_name LIKE ? OR ip_address LIKE ?)');
    const term = `%${search.trim()}%`;
    params.push(term, term, term);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limitNum = Math.min(parseInt(limit) || 100, 250);

  const logins = db.prepare(`
    SELECT * FROM user_logins
    ${whereClause}
    ORDER BY id DESC
    LIMIT ?
  `).all(...params, limitNum);

  const stats = db.prepare(`
    SELECT 
      COUNT(*) as total_logins,
      SUM(CASE WHEN login_status = 'SUCCESS' THEN 1 ELSE 0 END) as successful_logins,
      SUM(CASE WHEN login_status != 'SUCCESS' THEN 1 ELSE 0 END) as failed_logins,
      COUNT(DISTINCT user_id) as active_users
    FROM user_logins
    ${whereClause}
  `).get(...params);

  res.json({
    stats: {
      totalLogins: stats?.total_logins || 0,
      successfulLogins: stats?.successful_logins || 0,
      failedLogins: stats?.failed_logins || 0,
      activeUsers: stats?.active_users || 0
    },
    logins
  });
});

// ---------------- DASHBOARD ROUTES ---------------- //

app.get('/api/dashboard/stats', authenticateToken, (req, res) => {
  const isAdmin = req.user.role === 'admin';

  let vehicleFilter = '';
  let params = [];

  if (!isAdmin) {
    const accessibleVehicleIds = getAccessibleVehicleIdsForUser(req.user.id);
    if (accessibleVehicleIds.length === 0) {
      vehicleFilter = 'WHERE 1 = 0';
      params = [];
    } else {
      const vPlaceholders = accessibleVehicleIds.map(() => '?').join(',');
      vehicleFilter = `WHERE v.id IN (${vPlaceholders})`;
      params = [...accessibleVehicleIds];
    }
  }

  const vFilterBase = vehicleFilter ? vehicleFilter.replace(/^WHERE\s+/, '') : '';
  const totalVehicles = db.prepare(`SELECT COUNT(*) as count FROM vehicles v ${vehicleFilter}`).get(...params).count;
  const activeVehicles = db.prepare(`SELECT COUNT(*) as count FROM vehicles v WHERE ${vFilterBase ? `(${vFilterBase}) AND ` : ''}(v.status = 'active' OR v.status = 'moving')`).get(...params).count;
  const inactiveVehicles = db.prepare(`SELECT COUNT(*) as count FROM vehicles v WHERE ${vFilterBase ? `(${vFilterBase}) AND ` : ''}v.status = 'inactive'`).get(...params).count;
  const movingVehicles = db.prepare(`SELECT COUNT(*) as count FROM vehicles v WHERE ${vFilterBase ? `(${vFilterBase}) AND ` : ''}v.status = 'moving'`).get(...params).count;

  const avgSpeedRow = db.prepare(`SELECT AVG(v.current_speed) as avgSpeed FROM vehicles v WHERE ${vFilterBase ? `(${vFilterBase}) AND ` : ''}v.status = 'moving'`).get(...params);
  const avgSpeed = avgSpeedRow && avgSpeedRow.avgSpeed ? parseFloat(avgSpeedRow.avgSpeed.toFixed(1)) : 0;

  const totalUsers = isAdmin ? db.prepare('SELECT COUNT(*) as count FROM users').get().count : 1;
  const totalRoutes = isAdmin
    ? db.prepare('SELECT COUNT(*) as count FROM routes').get().count
    : db.prepare(`SELECT COUNT(*) as count FROM routes r JOIN vehicles v ON (r.vehicle_id = v.id OR (r.vehicle_registration_no IS NOT NULL AND LOWER(TRIM(r.vehicle_registration_no)) = LOWER(TRIM(v.registration_no)))) ${vehicleFilter}`).get(...params).count;

  // Recent vehicles with route info (slice LIMIT 6 first before joining routes for instant execution)
  const recentVehiclesQuery = `
    SELECT v.*, u.name as owner_name, u.email as owner_email, r.route_name, r.start_location_name, r.end_location_name, r.total_distance_km
    FROM (
      SELECT * FROM vehicles v ${vehicleFilter} ORDER BY v.updated_at DESC LIMIT 6
    ) v
    LEFT JOIN users u ON v.assigned_user_id = u.id
    LEFT JOIN routes r ON r.id = (
      SELECT id FROM routes 
      WHERE (vehicle_id = v.id OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM(v.registration_no))))
      ORDER BY is_active DESC, id DESC LIMIT 1
    )
    ORDER BY v.updated_at DESC
  `;
  const recentVehicles = db.prepare(recentVehiclesQuery).all(...params);

  res.json({
    stats: {
      totalVehicles,
      activeVehicles,
      inactiveVehicles,
      movingVehicles,
      avgSpeed,
      totalUsers,
      totalRoutes
    },
    recentVehicles
  });
});

// ---------------- VEHICLE MANAGEMENT ROUTES ---------------- //

app.get('/api/vehicles', authenticateToken, (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const { search, type, status, userId } = req.query;

  let conditions = [];
  let params = [];

  // Strict RBAC: normal users can ONLY ever see their own vehicles (and all vehicles allocated to their mobile number)
  if (!isAdmin) {
    const accessibleVehicleIds = getAccessibleVehicleIdsForUser(req.user.id);
    if (accessibleVehicleIds.length === 0) {
      conditions.push('1 = 0');
    } else {
      const vPlaceholders = accessibleVehicleIds.map(() => '?').join(',');
      conditions.push(`v.id IN (${vPlaceholders})`);
      params.push(...accessibleVehicleIds);
    }
  } else if (userId && userId !== 'all') {
    const accessibleVehicleIds = getAccessibleVehicleIdsForUser(userId);
    if (accessibleVehicleIds.length === 0) {
      conditions.push('1 = 0');
    } else {
      const vPlaceholders = accessibleVehicleIds.map(() => '?').join(',');
      conditions.push(`v.id IN (${vPlaceholders})`);
      params.push(...accessibleVehicleIds);
    }
  }

  if (search && search.trim() !== '') {
    conditions.push('(v.registration_no LIKE ? OR v.name_model LIKE ? OR v.device_id LIKE ? OR v.imei_number LIKE ?)');
    const searchTerm = `%${search.trim()}%`;
    params.push(searchTerm, searchTerm, searchTerm, searchTerm);
  }

  if (type && type !== 'all') {
    conditions.push('v.vehicle_type = ?');
    params.push(type);
  }

  if (status && status !== 'all') {
    if (status === 'active') {
      conditions.push('(v.status = "active" OR v.status = "moving")');
    } else {
      conditions.push('v.status = ?');
      params.push(status);
    }
  }

  const isLite = req.query.lite === '1' || req.query.lite === 'true';
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const baseVehiclesSql = `
    SELECT 
      v.*,
      COALESCE(v.owner_name, u.name) as owner_name,
      v.owner_name as truck_owner_name,
      u.name as customer_name,
      u.email as owner_email,
      u.phone as owner_phone,
      u.phone as customer_mobile
    FROM vehicles v
    LEFT JOIN users u ON v.assigned_user_id = u.id
    ${whereClause}
    ORDER BY v.id DESC
  `;
  const baseVehicles = db.prepare(baseVehiclesSql).all(...params);
  if (baseVehicles.length === 0) {
    return res.json([]);
  }

  // Batch-load routes, toll sums, and stoppage counts in O(1) queries instead of N*3 correlated subqueries
  const routeCols = isLite
    ? 'id, vehicle_id, vehicle_registration_no, route_name, start_location_name, end_location_name, start_lat, start_lng, end_lat, end_lng, total_distance_km, estimated_travel_time_min, route_color, start_trip_time, end_trip_time'
    : 'id, vehicle_id, vehicle_registration_no, route_name, start_location_name, end_location_name, start_lat, start_lng, end_lat, end_lng, overview_polyline, toll_gates_json, total_distance_km, estimated_travel_time_min, route_color, start_trip_time, end_trip_time';

  const allRoutes = db.prepare(`SELECT ${routeCols} FROM routes ORDER BY is_active DESC, id DESC`).all();
  const routeByVehicleId = new Map();
  const routeByLowerReg = new Map();
  for (const r of allRoutes) {
    if (r.vehicle_id != null && !routeByVehicleId.has(r.vehicle_id)) {
      routeByVehicleId.set(r.vehicle_id, r);
    }
    if (r.vehicle_registration_no) {
      const regKey = String(r.vehicle_registration_no).trim().toLowerCase();
      if (regKey && !routeByLowerReg.has(regKey)) {
        routeByLowerReg.set(regKey, r);
      }
    }
  }

  const tollSumByRouteId = new Map();
  for (const row of db.prepare('SELECT route_id, SUM(charges) as total_charges FROM manual_toll_gates GROUP BY route_id').all()) {
    tollSumByRouteId.set(row.route_id, row.total_charges);
  }

  const stoppageCountByRouteId = new Map();
  for (const row of db.prepare('SELECT route_id, COUNT(*) as cnt FROM stoppages GROUP BY route_id').all()) {
    stoppageCountByRouteId.set(row.route_id, row.cnt);
  }

  const vehicles = baseVehicles.map(v => {
    const regKey = v.registration_no ? String(v.registration_no).trim().toLowerCase() : '';
    const r = routeByVehicleId.get(v.id) || (regKey ? routeByLowerReg.get(regKey) : null) || null;
    const tollSum = r ? tollSumByRouteId.get(r.id) : undefined;
    const stopCnt = r ? stoppageCountByRouteId.get(r.id) : undefined;
    const base = {
      ...v,
      route_id: r ? r.id : null,
      route_name: r ? r.route_name : null,
      start_location_name: r ? r.start_location_name : null,
      end_location_name: r ? r.end_location_name : null,
      start_lat: r ? r.start_lat : null,
      start_lng: r ? r.start_lng : null,
      end_lat: r ? r.end_lat : null,
      end_lng: r ? r.end_lng : null,
      total_distance_km: r && r.total_distance_km != null ? r.total_distance_km : 150,
      estimated_travel_time_min: r && r.estimated_travel_time_min != null ? r.estimated_travel_time_min : 180,
      route_color: r ? r.route_color : null,
      start_trip_time: (r && r.start_trip_time) || v.start_trip_time || '08:00',
      end_trip_time: (r && r.end_trip_time) || v.end_trip_time || '18:00',
      total_toll_fee: tollSum !== undefined && tollSum !== null ? tollSum : (v.total_toll_fee !== undefined && v.total_toll_fee !== null ? v.total_toll_fee : 340),
      stoppages_count: stopCnt !== undefined && stopCnt !== null ? stopCnt : (v.stoppages_count !== undefined && v.stoppages_count !== null ? v.stoppages_count : 2)
    };
    if (!isLite) {
      base.overview_polyline = r ? r.overview_polyline : null;
      base.toll_gates_json = r ? r.toll_gates_json : null;
    }
    return base;
  });

  res.json(vehicles);
});

// Get all trips/routes recorded for a specific vehicle
app.get('/api/vehicles/:id/trips', authenticateToken, (req, res) => {
  const vehicleId = req.params.id;

  // Strict User Isolation: Regular users can ONLY ever access trips for their own accessible vehicles
  if (req.user.role !== 'admin') {
    const accessibleIds = getAccessibleVehicleIdsForUser(req.user.id);
    if (!accessibleIds.includes(parseInt(vehicleId))) {
      return res.status(403).json({ error: 'Access denied: You do not have permission to view trips for this vehicle.' });
    }
  }

  try {
    const vInfo = db.prepare('SELECT registration_no FROM vehicles WHERE id = ?').get(vehicleId);
    const regNo = (vInfo?.registration_no || '').trim();

    let trips = db.prepare(`
      SELECT r.*,
        (SELECT COUNT(*) FROM stoppages WHERE route_id = r.id) as sql_stoppages_count,
        (SELECT COALESCE(SUM(charges), 0) FROM manual_toll_gates WHERE route_id = r.id) as sql_tolls_amount,
        v.stoppages_count as veh_stoppages_count,
        v.total_toll_fee as veh_total_toll_fee
      FROM routes r
      LEFT JOIN vehicles v ON (r.vehicle_id = v.id)
      WHERE r.vehicle_id = ?
         OR (r.vehicle_registration_no IS NOT NULL AND LOWER(TRIM(r.vehicle_registration_no)) = LOWER(TRIM(?)))
      ORDER BY r.id DESC
    `).all(vehicleId, regNo);

    // Auto-heal vehicle_id on matching routes so they remain tightly bound
    if (trips.length > 0) {
      const vIdInt = parseInt(vehicleId);
      const healStmt = db.prepare('UPDATE routes SET vehicle_id = ? WHERE id = ?');
      for (const t of trips) {
        if (t.vehicle_id !== vIdInt) {
          try { healStmt.run(vIdInt, t.id); } catch (_) { }
        }
      }
    }

    const formattedTrips = trips.map(t => {
      let waypoints = [];
      if (t.waypoints_json) {
        try {
          const wp = typeof t.waypoints_json === 'string' ? JSON.parse(t.waypoints_json) : t.waypoints_json;
          if (Array.isArray(wp) && wp.length > 0) waypoints = wp;
        } catch (_) { }
      }
      if (waypoints.length === 0) {
        try {
          const sqlStops = db.prepare('SELECT * FROM stoppages WHERE route_id = ? ORDER BY sequence_order ASC').all(t.id);
          if (sqlStops && sqlStops.length > 0) waypoints = sqlStops;
        } catch (_) { }
      }

      let tollGates = [];
      if (t.toll_gates_json) {
        try {
          const tg = typeof t.toll_gates_json === 'string' ? JSON.parse(t.toll_gates_json) : t.toll_gates_json;
          if (Array.isArray(tg) && tg.length > 0) tollGates = tg;
        } catch (_) { }
      }
      if (tollGates.length === 0) {
        try {
          const sqlTolls = db.prepare('SELECT * FROM manual_toll_gates WHERE route_id = ?').all(t.id);
          if (sqlTolls && sqlTolls.length > 0) tollGates = sqlTolls;
        } catch (_) { }
      }

      const stopsCount = (t.stoppages_count != null && Number(t.stoppages_count) > 0)
        ? Number(t.stoppages_count)
        : (waypoints.length || t.sql_stoppages_count || t.veh_stoppages_count || 0);
      const tollsAmount = (t.total_toll_fee != null && Number(t.total_toll_fee) > 0)
        ? Number(t.total_toll_fee)
        : (tollGates.reduce((sum, item) => sum + (Number(item.charges) || 0), 0) || t.sql_tolls_amount || t.veh_total_toll_fee || 0);

      return {
        ...t,
        waypoints,
        toll_gates: tollGates,
        stoppages_count: stopsCount,
        total_toll_fee: tollsAmount,
        total_tolls_amount: tollsAmount
      };
    });

    res.json(formattedTrips);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch vehicle trips: ' + err.message });
  }
});

// Activate a specific historical trip/route for a vehicle (Admin or Assigned User)
app.put('/api/routes/:id/activate', authenticateToken, (req, res) => {
  const routeId = req.params.id;
  try {
    const route = db.prepare('SELECT * FROM routes WHERE id = ?').get(routeId);
    if (!route) return res.status(404).json({ error: 'Route not found' });

    // If regular user, verify vehicle assignment
    if (req.user.role !== 'admin') {
      const accessibleIds = getAccessibleVehicleIdsForUser(req.user.id);
      if (!accessibleIds.includes(route.vehicle_id)) {
        return res.status(403).json({ error: 'Unauthorized: You can only activate trips for your assigned vehicle.' });
      }
    }

    db.prepare('UPDATE routes SET is_active = 0 WHERE vehicle_id = ?').run(route.vehicle_id);
    db.prepare('UPDATE routes SET is_active = 1 WHERE id = ?').run(routeId);

    // Also update vehicle's quick telemetry
    db.prepare(`
      UPDATE vehicles
      SET 
        start_trip_time = COALESCE(?, start_trip_time),
        end_trip_time = COALESCE(?, end_trip_time),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(route.start_trip_time, route.end_trip_time, route.vehicle_id);

    res.json({ success: true, message: 'Trip activated successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to activate trip: ' + err.message });
  }
});

// Update a specific route's operational status (moving / stop / parking)
app.put('/api/routes/:id/operational-status', authenticateToken, (req, res) => {
  const routeId = req.params.id;
  const { operational_status } = req.body;
  if (!['moving', 'stop', 'parking', 'active', 'inactive', 'stopped'].includes(operational_status)) {
    return res.status(400).json({ error: 'Invalid operational status' });
  }

  try {
    const route = db.prepare('SELECT * FROM routes WHERE id = ?').get(routeId);
    if (!route) return res.status(404).json({ error: 'Route not found' });

    // Regular users can only update routes for their assigned vehicles
    if (req.user.role !== 'admin') {
      const accessibleIds = getAccessibleVehicleIdsForUser(req.user.id);
      if (!accessibleIds.includes(route.vehicle_id)) {
        return res.status(403).json({ error: 'Unauthorized' });
      }
    }

    db.prepare('UPDATE routes SET operational_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(operational_status, routeId);

    // Update vehicle status & current speed accordingly
    let newSpeed = 0;
    if (operational_status === 'moving') {
      newSpeed = 48;
    } else if (operational_status === 'stop' || operational_status === 'parking') {
      newSpeed = 0;
    }
    db.prepare('UPDATE vehicles SET status = ?, current_speed = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      operational_status,
      newSpeed,
      route.vehicle_id
    );

    const updatedRoute = db.prepare('SELECT * FROM routes WHERE id = ?').get(routeId);
    if (updatedRoute) supabaseService.syncRoute(updatedRoute);
    const updatedVeh = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(route.vehicle_id);
    if (updatedVeh) supabaseService.syncVehicle(updatedVeh);

    res.json({ success: true, operational_status, vehicle_id: route.vehicle_id, current_speed: newSpeed });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update operational status: ' + err.message });
  }
});

// Update vehicle status directly (moving / stop / parking)
app.put('/api/vehicles/:id/status', authenticateToken, (req, res) => {
  const vehicleId = req.params.id;
  const { status } = req.body;
  if (!['moving', 'stop', 'parking', 'active', 'inactive', 'stopped'].includes(status)) {
    return res.status(400).json({ error: 'Invalid vehicle status' });
  }

  try {
    const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
    if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });

    let newSpeed = 0;
    if (status === 'moving') {
      newSpeed = 48;
    } else if (status === 'stop' || status === 'parking' || status === 'stopped') {
      newSpeed = 0;
    }

    db.prepare('UPDATE vehicles SET status = ?, current_speed = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      status,
      newSpeed,
      vehicleId
    );
    db.prepare('UPDATE routes SET operational_status = ?, updated_at = CURRENT_TIMESTAMP WHERE vehicle_id = ? AND is_active = 1').run(
      status,
      vehicleId
    );

    res.json({ success: true, status, vehicle_id: vehicleId, current_speed: newSpeed });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update vehicle status: ' + err.message });
  }
});

app.get('/api/vehicles/:id', authenticateToken, (req, res) => {
  const vehicleId = req.params.id;

  const vehicle = db.prepare(`
    SELECT v.*, u.name as owner_name, u.email as owner_email, u.phone as owner_phone
    FROM vehicles v
    LEFT JOIN users u ON v.assigned_user_id = u.id
    WHERE v.id = ?
  `).get(vehicleId);

  if (!vehicle) {
    return res.status(404).json({ error: 'Vehicle not found' });
  }

  // Strict User Isolation: Regular users can ONLY ever access their own assigned vehicles
  if (req.user.role !== 'admin') {
    const accessibleIds = getAccessibleVehicleIdsForUser(req.user.id);
    if (!accessibleIds.includes(vehicle.id)) {
      return res.status(403).json({ error: 'Access denied: You do not have permission to view this vehicle.' });
    }
  }

  // Get active route details for this specific vehicle (by vehicle_id or vehicle_registration_no)
  let activeRoute = db.prepare(`
    SELECT * FROM routes 
    WHERE (vehicle_id = ? OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM(?))))
    ORDER BY is_active DESC, id DESC LIMIT 1
  `).get(vehicleId, vehicle.registration_no || '');

  // Automatically heal and bind route to vehicle ID permanently
  if (activeRoute && activeRoute.vehicle_id !== vehicle.id) {
    try {
      db.prepare('UPDATE routes SET vehicle_id = ? WHERE id = ?').run(vehicle.id, activeRoute.id);
    } catch (_) { }
  }

  let stoppages = [];
  let manualTolls = [];

  if (activeRoute) {
    stoppages = db.prepare('SELECT * FROM stoppages WHERE route_id = ? ORDER BY sequence_order ASC').all(activeRoute.id);
    manualTolls = db.prepare('SELECT * FROM manual_toll_gates WHERE route_id = ? ORDER BY id ASC').all(activeRoute.id);

    // Fallback to waypoints_json if stoppages table is empty
    if ((!stoppages || stoppages.length === 0) && activeRoute.waypoints_json) {
      try {
        const parsedWp = typeof activeRoute.waypoints_json === 'string' ? JSON.parse(activeRoute.waypoints_json) : activeRoute.waypoints_json;
        if (Array.isArray(parsedWp)) {
          stoppages = parsedWp.map((wp, idx) => ({
            id: wp.id || (idx + 1),
            route_id: activeRoute.id,
            sequence_order: wp.sequence_order || (idx + 1),
            name: wp.name || `Stoppage #${idx + 1}`,
            address: wp.address || `Location (${wp.lat}, ${wp.lng})`,
            lat: wp.lat,
            lng: wp.lng,
            stop_duration_mins: wp.duration || wp.stop_duration_mins || 20
          }));
        }
      } catch (e) { }
    }

    // Fallback to toll_gates_json if manual_toll_gates is empty
    if ((!manualTolls || manualTolls.length === 0) && activeRoute.toll_gates_json) {
      try {
        const parsedTolls = typeof activeRoute.toll_gates_json === 'string' ? JSON.parse(activeRoute.toll_gates_json) : activeRoute.toll_gates_json;
        if (Array.isArray(parsedTolls)) {
          manualTolls = parsedTolls;
        }
      } catch (e) { }
    }
  }

  res.json({
    vehicle,
    activeRoute,
    stoppages,
    manualTolls
  });
});

// Add New Vehicle (Admin Only)
app.post('/api/vehicles', authenticateToken, requireAdmin, async (req, res) => {
  const {
    registration_no,
    name_model,
    vehicle_type,
    device_id,
    imei_number,
    chassis_number,
    fuel_type,
    assigned_user_id,
    max_speed_limit,
    current_lat,
    current_lng,
    status,
    axle_type
  } = req.body;

  if (!registration_no || !name_model || !vehicle_type) {
    return res.status(400).json({ error: 'Registration number, vehicle name/model, and vehicle type are required.' });
  }

  const cleanReg = registration_no.trim().toUpperCase();
  if (!isValidIndianVehicleReg(cleanReg)) {
    return res.status(400).json({
      error: 'Please enter a valid Indian vehicle registration number format (e.g. MH-12-RN-4589 or DL-01-AB-1024 or CG-04-A-1234).'
    });
  }

  // Check duplicate ONLY for the same user (Different users are allowed to have the same vehicle number!)
  const targetUserId = assigned_user_id ? parseInt(assigned_user_id) : null;
  const existing = targetUserId
    ? db.prepare('SELECT id FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM(?)) AND assigned_user_id = ?').get(cleanReg, targetUserId)
    : db.prepare('SELECT id FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM(?)) AND assigned_user_id IS NULL').get(cleanReg);
  if (existing) {
    // If vehicle already exists for this user, reuse existing vehicle smoothly without error
    const existingVehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(existing.id);
    return res.status(200).json({
      message: `Vehicle with registration ${cleanReg} already exists and is ready for use.`,
      vehicle: existingVehicle,
      id: existing.id
    });
  }

  const defaultLat = current_lat || 19.0760; // Mumbai default or provided
  const defaultLng = current_lng || 72.8777;

  try {
    const insertStmt = db.prepare(`
      INSERT INTO vehicles (
        registration_no, name_model, vehicle_type, device_id, imei_number, chassis_number,
        fuel_type, assigned_user_id, status, max_speed_limit, current_lat, current_lng, axle_type
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = insertStmt.run(
      cleanReg,
      name_model.trim(),
      vehicle_type,
      device_id ? device_id.trim() : `GPS-TRK-${Date.now().toString().slice(-6)}`,
      imei_number && String(imei_number).trim() ? String(imei_number).trim() : null,
      chassis_number && String(chassis_number).trim() ? String(chassis_number).trim().toUpperCase() : null,
      fuel_type || 'Diesel',
      assigned_user_id ? parseInt(assigned_user_id) : null,
      status || 'active',
      max_speed_limit ? parseFloat(max_speed_limit) : 80,
      defaultLat,
      defaultLng,
      axle_type || '4-axle'
    );

    const newVehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(result.lastInsertRowid);
    if (newVehicle) {
      await supabaseService.syncVehicle(newVehicle, db);
      if (assigned_user_id) {
        const assignedUid = parseInt(assigned_user_id);
        const assignedUser = db.prepare('SELECT phone, email FROM users WHERE id = ?').get(assignedUid);
        db.prepare(`
          INSERT INTO vehicle_allocations (vehicle_id, user_id, allocated_by, route_id, allocation_status, notes)
          VALUES (?, ?, ?, NULL, 'ACTIVE', 'Admin created vehicle and assigned to user')
        `).run(newVehicle.id, assignedUid, req.user.id);

        await supabaseService.syncVehicleAllocation({
          vehicle_id: newVehicle.id,
          user_id: assignedUid,
          registration_no: newVehicle.registration_no,
          user_phone: assignedUser?.phone,
          user_email: assignedUser?.email,
          allocated_by: req.user.id,
          route_id: null,
          allocation_status: 'ACTIVE',
          notes: 'Admin created vehicle and assigned to user'
        });
      }
    }
    res.status(201).json(newVehicle);
  } catch (err) {
    res.status(500).json({ error: 'Failed to create vehicle: ' + err.message });
  }
});

// Edit Vehicle (Admin Only)
app.put('/api/vehicles/:id', authenticateToken, requireAdmin, async (req, res) => {
  const vehicleId = req.params.id;
  const {
    registration_no,
    name_model,
    vehicle_type,
    device_id,
    imei_number,
    chassis_number,
    fuel_type,
    assigned_user_id,
    max_speed_limit,
    status,
    axle_type
  } = req.body;

  const vehicle = db.prepare('SELECT id, registration_no, assigned_user_id, device_id, current_speed FROM vehicles WHERE id = ?').get(vehicleId);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });

  const cleanReg = registration_no.trim().toUpperCase();
  if (!isValidIndianVehicleReg(cleanReg)) {
    return res.status(400).json({
      error: 'Please enter a valid Indian vehicle registration number format (e.g. MH-12-RN-4589 or DL-01-AB-1024 or CG-04-A-1234).'
    });
  }

  // Check duplicate ONLY for the same user (excluding this vehicle itself)
  const targetUserId = assigned_user_id ? parseInt(assigned_user_id) : null;
  const existingOther = targetUserId
    ? db.prepare('SELECT id FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM(?)) AND assigned_user_id = ? AND id != ?').get(cleanReg, targetUserId, vehicleId)
    : db.prepare('SELECT id FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM(?)) AND assigned_user_id IS NULL AND id != ?').get(cleanReg, vehicleId);
  if (existingOther) {
    return res.status(400).json({ error: `Another vehicle with registration ${cleanReg} already exists for this selected user.` });
  }

  try {
    const safeStatus = status || 'active';
    let targetSpeed = (vehicle && vehicle.current_speed) || 0;
    if (safeStatus === 'stop' || safeStatus === 'parking' || safeStatus === 'stopped') {
      targetSpeed = 0;
    } else if (safeStatus === 'moving') {
      targetSpeed = (targetSpeed > 0) ? targetSpeed : 48;
    }

    db.prepare(`
      UPDATE vehicles SET
        registration_no = ?,
        name_model = ?,
        vehicle_type = ?,
        device_id = ?,
        imei_number = ?,
        chassis_number = ?,
        fuel_type = ?,
        assigned_user_id = ?,
        max_speed_limit = ?,
        status = ?,
        current_speed = ?,
        axle_type = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      cleanReg,
      name_model.trim(),
      vehicle_type,
      device_id ? device_id.trim() : (vehicle.device_id || `GPS-TRK-${vehicleId}`),
      imei_number && String(imei_number).trim() ? String(imei_number).trim() : null,
      chassis_number && String(chassis_number).trim() ? String(chassis_number).trim().toUpperCase() : null,
      fuel_type,
      assigned_user_id ? parseInt(assigned_user_id) : null,
      max_speed_limit ? parseFloat(max_speed_limit) : 80,
      safeStatus,
      targetSpeed,
      axle_type || '4-axle',
      vehicleId
    );

    if (safeStatus === 'moving' || safeStatus === 'stop' || safeStatus === 'parking') {
      db.prepare('UPDATE routes SET operational_status = ? WHERE vehicle_id = ? AND is_active = 1').run(safeStatus, vehicleId);
    }

    const updated = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
    if (updated) {
      await supabaseService.syncVehicle({ ...updated, previousRegistrationNo: vehicle.registration_no }, db);

      // Track user allocation changes
      if (assigned_user_id && parseInt(assigned_user_id) !== vehicle.assigned_user_id) {
        const assignedUid = parseInt(assigned_user_id);
        const assignedUser = db.prepare('SELECT phone, email FROM users WHERE id = ?').get(assignedUid);
        const activeRoute = db.prepare('SELECT id FROM routes WHERE vehicle_id = ? AND is_active = 1').get(vehicleId);
        db.prepare(`
          INSERT INTO vehicle_allocations (vehicle_id, user_id, allocated_by, route_id, allocation_status, notes)
          VALUES (?, ?, ?, ?, 'ACTIVE', 'Admin updated vehicle user assignment')
        `).run(vehicleId, assignedUid, req.user.id, activeRoute ? activeRoute.id : null);

        await supabaseService.syncVehicleAllocation({
          vehicle_id: parseInt(vehicleId),
          user_id: assignedUid,
          registration_no: updated.registration_no,
          user_phone: assignedUser?.phone,
          user_email: assignedUser?.email,
          allocated_by: req.user.id,
          route_id: activeRoute ? activeRoute.id : null,
          allocation_status: 'ACTIVE',
          notes: 'Admin updated vehicle user assignment'
        });
      }
    }
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update vehicle: ' + err.message });
  }
});

// Helper to permanently delete a vehicle record while preserving its corridors and telemetry
async function deleteVehicleById(vehicleId) {
  // Preserve vehicle registration and name in routes before detaching
  const veh = db.prepare('SELECT registration_no, name_model FROM vehicles WHERE id = ?').get(vehicleId);
  if (veh && veh.registration_no) {
    try {
      db.prepare('UPDATE routes SET vehicle_registration_no = COALESCE(vehicle_registration_no, ?) WHERE vehicle_id = ?').run(veh.registration_no, vehicleId);
    } catch (_) { }
  }

  // Mirror all routes for this vehicle into saved_corridors so they are 100% permanently immortal
  try {
    const routesToSave = db.prepare('SELECT * FROM routes WHERE vehicle_id = ?').all(vehicleId);
    for (const r of routesToSave) {
      const cleanRName = (r.route_name || `${r.start_location_name} to ${r.end_location_name}`)
        .replace(/^[A-Z0-9]{8,12}:\s*/i, '')
        .replace(/\r?\n/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const sLoc = (r.start_location_name || '').replace(/\r?\n/g, ' ').trim();
      const eLoc = (r.end_location_name || '').replace(/\r?\n/g, ' ').trim();

      const existingCorridor = db.prepare(`
        SELECT id FROM saved_corridors 
        WHERE LOWER(TRIM(route_name)) = LOWER(TRIM(?))
           OR (LOWER(TRIM(start_location_name)) = LOWER(TRIM(?)) AND LOWER(TRIM(end_location_name)) = LOWER(TRIM(?)))
      `).get(cleanRName, sLoc, eLoc);

      if (!existingCorridor) {
        const info = db.prepare(`
          INSERT INTO saved_corridors (
            route_name, start_location_name, start_address, start_lat, start_lng,
            end_location_name, end_address, end_lat, end_lng,
            total_distance_km, estimated_travel_time_min,
            overview_polyline, waypoints_json, toll_gates_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          cleanRName,
          sLoc, r.start_address || '', r.start_lat, r.start_lng,
          eLoc, r.end_address || '', r.end_lat, r.end_lng,
          r.total_distance_km || 0, r.estimated_travel_time_min || 0,
          r.overview_polyline || '[]', r.waypoints_json || '[]', r.toll_gates_json || '[]'
        );
        const savedC = db.prepare('SELECT * FROM saved_corridors WHERE id = ?').get(info.lastInsertRowid);
        if (savedC) supabaseService.syncCorridor(savedC);
      }
    }
  } catch (_) { }

  // Detach vehicle_id from routes (DO NOT DELETE ROUTES - PRESERVED PERMANENTLY)
  db.prepare('UPDATE routes SET vehicle_id = NULL WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('DELETE FROM fastag_transactions WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('DELETE FROM vehicle_allocations WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('DELETE FROM vehicles WHERE id = ?').run(vehicleId);
  await supabaseService.deleteVehicle(vehicleId);
}

// Delete Vehicle (Admin Only) - PERMANENTLY PRESERVE ALL ROUTES AND CORRIDORS
app.delete('/api/vehicles/:id', authenticateToken, requireAdmin, async (req, res) => {
  const vehicleId = req.params.id;
  try {
    await deleteVehicleById(vehicleId);
    res.json({ message: 'Vehicle deleted successfully. All saved routes permanently preserved.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete vehicle: ' + err.message });
  }
});

// Bulk Delete Vehicles (Admin Only)
app.post('/api/vehicles/bulk-delete', authenticateToken, requireAdmin, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }
  try {
    for (const vehicleId of ids) {
      await deleteVehicleById(vehicleId);
    }
    res.json({ message: `Successfully deleted ${ids.length} vehicles. All saved routes permanently preserved.` });
  } catch (err) {
    res.status(500).json({ error: 'Failed to bulk delete vehicles: ' + err.message });
  }
});

// ---------------- USER MANAGEMENT ROUTES (ADMIN ONLY) ---------------- //

app.get('/api/users', authenticateToken, requireAdmin, (req, res) => {
  const { search, status } = req.query;
  let conditions = [];
  let params = [];

  if (search && search.trim() !== '') {
    conditions.push('(name LIKE ? OR email LIKE ? OR phone LIKE ?)');
    const q = `%${search.trim()}%`;
    params.push(q, q, q);
  }

  if (status && status !== 'all') {
    conditions.push('status = ?');
    params.push(status);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const sql = `
    SELECT 
      u.id, u.name, u.email, u.phone, u.role, u.status, u.avatar_color, u.company_name,
      COALESCE(u.show_fastag_tab, 1) as show_fastag_tab, u.created_at,
      COUNT(DISTINCT coalesce_v.id) as vehicle_count,
      COUNT(DISTINCT r.id) as trip_count,
      GROUP_CONCAT(DISTINCT coalesce_v.registration_no) as assigned_reg_nos
    FROM users u
    LEFT JOIN (
      SELECT id, registration_no, assigned_user_id FROM vehicles
      UNION
      SELECT v2.id, v2.registration_no, va.user_id as assigned_user_id
      FROM vehicle_allocations va
      JOIN vehicles v2 ON va.vehicle_id = v2.id
    ) coalesce_v ON u.id = coalesce_v.assigned_user_id
    LEFT JOIN routes r ON coalesce_v.id = r.vehicle_id
    ${whereClause}
    GROUP BY u.id
    ORDER BY u.id DESC
  `;

  const users = db.prepare(sql).all(...params);
  res.json(users);
});

app.post('/api/users', authenticateToken, requireAdmin, async (req, res) => {
  const { name, email, password, phone, role, status, company_name, show_fastag_tab } = req.body;

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'User name is required' });
  }
  if (!password || !password.trim()) {
    return res.status(400).json({ error: 'Password is required' });
  }

  const cleanPhone = cleanPhoneNumber(phone || '');
  if (phone && phone.trim() && cleanPhone.length !== 10) {
    return res.status(400).json({ error: 'Please enter a valid 10-digit Indian mobile number.' });
  }

  // Strictly enforce 1 user per mobile number
  if (cleanPhone) {
    const allUsers = db.prepare('SELECT id, name, phone, email FROM users').all();
    const existingUser = allUsers.find(u => u.phone && cleanPhoneNumber(u.phone) === cleanPhone);
    if (existingUser) {
      return res.status(400).json({
        error: 'This phone number is already in use'
      });
    }
  }

  const hasValidEmail = email && email.trim() && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const userEmail = hasValidEmail
    ? email.trim().toLowerCase()
    : (cleanPhone ? `${cleanPhone}@gpstrackx.in` : `user.${Date.now()}@gpstrackx.in`);

  const colors = ['#EF4444', '#DC2626', '#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EC4899'];
  const avatarColor = colors[Math.floor(Math.random() * colors.length)];
  const hash = bcrypt.hashSync(password, 10);
  const formattedPhone = cleanPhone ? (phone && phone.trim().startsWith('+') ? phone.trim() : `+91 ${cleanPhone}`) : (phone || '');

  const showFastagTabVal = show_fastag_tab !== undefined
    ? (show_fastag_tab === true || Number(show_fastag_tab) === 1 ? 1 : 0)
    : 1;

  try {
    const result = db.prepare(`
      INSERT INTO users (name, email, password, phone, role, status, avatar_color, company_name, show_fastag_tab)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name.trim(), userEmail, hash, formattedPhone, role || 'user', status || 'active', avatarColor, company_name || null, showFastagTabVal);

    const newUser = db.prepare('SELECT id, name, email, phone, role, status, avatar_color, company_name, COALESCE(show_fastag_tab, 1) as show_fastag_tab, created_at FROM users WHERE id = ?').get(result.lastInsertRowid);
    try {
      await supabaseService.syncUser({ ...newUser, password: hash });
    } catch (e) { }
    return res.status(201).json(newUser);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create user: ' + err.message });
  }
});

// Helper: Process single fleet Excel record (User + Vehicle + FASTag Transactions)
async function processSingleFleetImport(item, adminUserId) {
  const { customerName, customerMobile, truckNumber, truckOwnerName, transactions } = item;

  if (!customerName || !customerName.trim()) {
    throw new Error('Customer Name is required from Sheet 0');
  }
  if (!customerMobile || !String(customerMobile).trim()) {
    throw new Error('Customer Mobile is required from Sheet 0');
  }
  if (!truckNumber || !String(truckNumber).trim()) {
    throw new Error('Truck Number is required from Sheet 0');
  }

  const cleanPhone = cleanPhoneNumber(customerMobile);
  if (!cleanPhone || cleanPhone.length !== 10) {
    throw new Error(`Customer Mobile "${customerMobile}" must be a valid 10-digit number`);
  }

  const cleanReg = String(truckNumber).replace(/[\s-]/g, '').toUpperCase();
  const ownerName = (truckOwnerName || '').trim() || null;
  const userName = customerName.trim();

  // 1. Resolve or Create User (Using Indexed Search)
  let targetUser = db.prepare('SELECT id, name, email, phone, role, status, avatar_color, company_name FROM users WHERE phone LIKE ? OR email = ?').get('%' + cleanPhone, `${cleanPhone}@gpstrackx.in`);
  let isNewUser = false;
  let userPasswordHash = null;

  if (!targetUser) {
    isNewUser = true;
    const colors = ['#EF4444', '#DC2626', '#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EC4899'];
    const avatarColor = colors[Math.floor(Math.random() * colors.length)];
    const defaultPassword = cleanPhone; // User mobile number as initial password
    userPasswordHash = bcrypt.hashSync(defaultPassword, 10);
    const userEmail = `${cleanPhone}@gpstrackx.in`;
    const formattedPhone = `+91 ${cleanPhone}`;

    const userInsert = db.prepare(`
      INSERT INTO users (name, email, password, phone, role, status, avatar_color, company_name)
      VALUES (?, ?, ?, ?, 'user', 'active', ?, ?)
    `).run(userName, userEmail, userPasswordHash, formattedPhone, avatarColor, ownerName);

    targetUser = db.prepare('SELECT id, name, email, phone, role, status, avatar_color, company_name, created_at FROM users WHERE id = ?').get(userInsert.lastInsertRowid);
  } else {
    // Update company name if provided and not previously set
    if (ownerName && (!targetUser.company_name || targetUser.company_name.trim() === '')) {
      db.prepare('UPDATE users SET company_name = ? WHERE id = ?').run(ownerName, targetUser.id);
      targetUser.company_name = ownerName;
    }
  }

  // 2. Resolve or Create Vehicle for this specific user
  let targetVehicle = db.prepare("SELECT * FROM vehicles WHERE UPPER(REPLACE(REPLACE(registration_no, '-', ''), ' ', '')) = ? AND assigned_user_id = ?").get(cleanReg, targetUser.id);
  if (!targetVehicle) {
    // Check if an unassigned vehicle exists with this registration
    targetVehicle = db.prepare("SELECT * FROM vehicles WHERE UPPER(REPLACE(REPLACE(registration_no, '-', ''), ' ', '')) = ? AND assigned_user_id IS NULL").get(cleanReg);
    if (targetVehicle) {
      db.prepare('UPDATE vehicles SET assigned_user_id = ?, owner_name = COALESCE(?, owner_name) WHERE id = ?').run(targetUser.id, ownerName, targetVehicle.id);
      targetVehicle.assigned_user_id = targetUser.id;
      if (ownerName) targetVehicle.owner_name = ownerName;
    }
  }

  if (!targetVehicle) {
    const vehInsert = db.prepare(`
      INSERT INTO vehicles (
        registration_no, name_model, vehicle_type, fuel_type, assigned_user_id,
        status, current_speed, max_speed_limit, current_lat, current_lng, axle_type, owner_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      cleanReg,
      `Commercial Truck (${cleanReg})`,
      'Commercial Truck (HCV / 3-Axle Truck)',
      'Diesel',
      targetUser.id,
      'stop',
      0,
      80,
      23.0125,
      79.0841,
      '3-Axle Rigid',
      ownerName
    );
    targetVehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehInsert.lastInsertRowid);
  } else {
    db.prepare('UPDATE vehicles SET assigned_user_id = ?, owner_name = COALESCE(?, owner_name) WHERE id = ?').run(targetUser.id, ownerName, targetVehicle.id);
    targetVehicle.assigned_user_id = targetUser.id;
    if (ownerName) targetVehicle.owner_name = ownerName;
  }

  // Record allocation in vehicle_allocations table in SQLite
  try {
    db.prepare(`
      INSERT INTO vehicle_allocations (vehicle_id, user_id, allocated_by, allocation_status, notes)
      VALUES (?, ?, ?, 'active', 'Allocated via Excel Import')
    `).run(targetVehicle.id, targetUser.id, adminUserId || 1);
  } catch (e) { }

  // 3. Process Sheet 1: FASTag Transactions (100% Idempotent & Deduplicated, Original Replaces Any Fake Route Tolls)
  let createdTxnsCount = 0;
  const txsToSync = [];
  const importedDateSet = new Set();

  if (Array.isArray(transactions) && transactions.length > 0) {
    try {
      const cols = db.prepare('PRAGMA table_info(fastag_transactions)').all().map(c => c.name);
      if (!cols.includes('description')) {
        db.exec('ALTER TABLE fastag_transactions ADD COLUMN description TEXT');
      }
    } catch (e) { }

    const insertTxStmt = db.prepare(`
      INSERT INTO fastag_transactions (
        transaction_id, netc_reference_no, tag_id, vehicle_id, vehicle_registration_no,
        vehicle_class, route_id, toll_plaza_name, description, highway_name, lat, lng,
        amount, base_toll_fee, gst_amount, concessionaire_name, gstin,
        lane_direction, payment_status, crossing_time, wallet_balance_before, wallet_balance_after
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(transaction_id) DO UPDATE SET
        vehicle_id = excluded.vehicle_id,
        vehicle_registration_no = excluded.vehicle_registration_no,
        route_id = NULL,
        toll_plaza_name = excluded.toll_plaza_name,
        description = excluded.description,
        amount = excluded.amount,
        base_toll_fee = excluded.base_toll_fee,
        crossing_time = excluded.crossing_time,
        wallet_balance_after = excluded.wallet_balance_after,
        wallet_balance_before = excluded.wallet_balance_before
    `);

    const insertAllTxns = db.transaction((txList) => {
      // Collect imported dates & remove any auto-generated fake route tolls for this vehicle on those dates
      for (const tx of txList) {
        const rawTime = tx.crossing_time || `${tx.transaction_date || ''} ${tx.transaction_time || '10:00:00'}`.trim();
        const { dateOnly } = parseFastagTimeParts(rawTime);
        if (dateOnly && /^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
          importedDateSet.add(dateOnly);
        }
      }

      if (importedDateSet.size > 0) {
        const fakeRowsForVeh = db.prepare(`
          SELECT id, crossing_time FROM fastag_transactions
          WHERE (UPPER(REPLACE(REPLACE(TRIM(vehicle_registration_no), '-', ''), ' ', '')) = ? OR vehicle_id = ?)
            AND (route_id IS NOT NULL OR transaction_id LIKE 'TXN-FTG-%')
            AND COALESCE(lane_direction, '') NOT LIKE 'Manual Route Toll%'
        `).all(cleanReg, targetVehicle.id);

        const delFakeStmt = db.prepare('DELETE FROM fastag_transactions WHERE id = ?');
        for (const fr of fakeRowsForVeh) {
          const { dateOnly } = parseFastagTimeParts(fr.crossing_time);
          if (dateOnly && importedDateSet.has(dateOnly)) {
            delFakeStmt.run(fr.id);
          }
        }
      }

      // Build lookup of existing authentic transactions for this vehicle so re-importing the same Excel never doubles
      const existingRows = db.prepare(`
        SELECT id, transaction_id, vehicle_registration_no, toll_plaza_name, description, amount, crossing_time
        FROM fastag_transactions
        WHERE UPPER(REPLACE(REPLACE(TRIM(vehicle_registration_no), '-', ''), ' ', '')) = ?
          AND (route_id IS NULL AND transaction_id NOT LIKE 'TXN-FTG-%')
      `).all(cleanReg);

      const existingSecondSigToTxnId = new Map();
      const existingMinuteSigToTxnId = new Map();
      for (const er of existingRows) {
        existingSecondSigToTxnId.set(buildFastagSignature(er, 'second'), er.transaction_id);
        existingMinuteSigToTxnId.set(buildFastagSignature(er, 'minute'), er.transaction_id);
      }

      const seenBatchTxnIds = new Set();
      const seenBatchSecondSigs = new Set();
      const seenBatchMinuteSigs = new Set();

      for (const tx of txList) {
        const rawTxn = String(tx.transaction_id || tx.transactionId || '').trim();
        const finalTime = tx.crossing_time || `${tx.transaction_date} ${tx.transaction_time || '10:00:00'}`;
        const amount = Math.abs(Number(tx.amount) || 0);
        const rawBalAfter = tx.closing_balance ?? tx.closingBalance;
        const balAfter = rawBalAfter !== undefined && rawBalAfter !== null && rawBalAfter !== '' ? (Number(rawBalAfter) || 0) : 0;
        const balBefore = balAfter + amount;
        const desc = String(tx.description || '').trim();

        const cleanInputTxn = rawTxn ? (rawTxn.includes('.') ? rawTxn.split('.')[0] : rawTxn) : '';
        const { secondKey, minuteKey } = parseFastagTimeParts(finalTime);
        const cleanPlaza = normalizeFastagPlaza(desc);
        const secondSig = `${cleanReg}|${secondKey}|${Math.round(amount * 100)}|${cleanPlaza}`;
        const minuteSig = `${cleanReg}|${minuteKey}|${Math.round(amount * 100)}|${cleanPlaza}`;

        // Deduplicate within the same Excel upload (exact TXN ID, exact second, or missing-TXN minute match)
        if (cleanInputTxn && seenBatchTxnIds.has(cleanInputTxn)) continue;
        if (seenBatchSecondSigs.has(secondSig)) continue;
        if (!cleanInputTxn && seenBatchMinuteSigs.has(minuteSig)) continue;

        // Reuse existing authentic transaction_id if the same slot/bill was already imported earlier
        let txnId = cleanInputTxn || existingSecondSigToTxnId.get(secondSig) || existingMinuteSigToTxnId.get(minuteSig);
        if (!txnId) {
          const detHash = crypto.createHash('md5').update(secondSig).digest('hex').slice(0, 12).toUpperCase();
          txnId = `IMP-${detHash}`;
        }

        seenBatchTxnIds.add(txnId);
        seenBatchSecondSigs.add(secondSig);
        seenBatchMinuteSigs.add(minuteSig);
        existingSecondSigToTxnId.set(secondSig, txnId);
        existingMinuteSigToTxnId.set(minuteSig, txnId);

        const netcRef = `NETC${txnId}`;
        const tagId = `TAG-${cleanReg}`;

        const tariff = fastagService.getTruckTollTariff(23.0125, 79.0841, desc);
        let plazaLat = tariff.lat || 23.0125;
        let plazaLng = tariff.lng || 79.0841;
        let highway = tariff.highway || 'National Highway Expressway Corridor';
        let concessionaire = tariff.concessionaire || 'National Highways Authority of India (NHAI)';
        let gstin = tariff.gstin || '23AAACN0123M1Z2';

        const lowerDesc = desc.toLowerCase();
        if (lowerDesc.includes('titarpani')) {
          plazaLat = 23.0125;
          plazaLng = 79.0841;
          highway = 'NH-44 (Narsinghpur - Lakhnadon Corridor)';
          concessionaire = 'NHAI Project Implementation Unit Narsinghpur';
        } else if (lowerDesc.includes('chitora')) {
          plazaLat = 23.8631;
          plazaLng = 78.8559;
          highway = 'NH-44 (Jhansi - Sagar - Lalitpur Corridor)';
          concessionaire = 'NHAI Project Implementation Unit Sagar';
        } else if (lowerDesc.includes('karrapur')) {
          plazaLat = 23.9512;
          plazaLng = 78.8824;
          highway = 'NH-44 (Sagar - Karrapur Bypass)';
          concessionaire = 'NHAI Project Implementation Unit Sagar';
        }

        insertTxStmt.run(
          txnId,
          netcRef,
          tagId,
          targetVehicle.id,
          cleanReg,
          'Commercial Truck (HCV / 3-Axle Truck)',
          null,
          desc || tariff.officialName,
          desc,
          highway,
          plazaLat,
          plazaLng,
          amount,
          amount,
          0,
          concessionaire,
          gstin,
          'Lane 04 - Dedicated FASTag ETC',
          'SUCCESS',
          finalTime,
          balBefore,
          balAfter
        );
        createdTxnsCount++;

        txsToSync.push({
          transaction_id: txnId,
          netc_reference_no: netcRef,
          tag_id: tagId,
          vehicle_id: targetVehicle.id,
          vehicle_registration_no: cleanReg,
          vehicle_class: 'Commercial Truck (HCV / 3-Axle Truck)',
          toll_plaza_name: desc || tariff.officialName,
          description: desc,
          highway_name: highway,
          lat: plazaLat,
          lng: plazaLng,
          amount,
          base_toll_fee: amount,
          gst_amount: 0,
          concessionaire_name: concessionaire,
          gstin,
          lane_direction: 'Lane 04 - Dedicated FASTag ETC',
          payment_status: 'SUCCESS',
          crossing_time: finalTime,
          wallet_balance_before: balBefore,
          wallet_balance_after: balAfter
        });
      }

      // Ensure dates present in this Excel ONLY retain exact rows from this Excel (eliminating any stale/foreign bills on those dates)
      if (importedDateSet.size > 0 && seenBatchTxnIds.size > 0) {
        const currentForVeh = db.prepare(`
          SELECT id, transaction_id, crossing_time
          FROM fastag_transactions
          WHERE UPPER(REPLACE(REPLACE(TRIM(vehicle_registration_no), '-', ''), ' ', '')) = ?
        `).all(cleanReg);
        const delStaleStmt = db.prepare('DELETE FROM fastag_transactions WHERE id = ?');
        for (const cr of currentForVeh) {
          const { dateOnly } = parseFastagTimeParts(cr.crossing_time);
          const txnKey = String(cr.transaction_id || '').trim().split('.')[0];
          if (dateOnly && importedDateSet.has(dateOnly) && !seenBatchTxnIds.has(txnKey)) {
            delStaleStmt.run(cr.id);
          }
        }
      }
    });

    insertAllTxns(transactions);

    try {
      const vehRows = db.prepare(`
        SELECT id, transaction_id, vehicle_registration_no, route_id, toll_plaza_name, description, amount, crossing_time
        FROM fastag_transactions
        WHERE UPPER(REPLACE(REPLACE(TRIM(vehicle_registration_no), '-', ''), ' ', '')) = ?
      `).all(cleanReg);
      const dedupedVehRows = deduplicateFastagRows(vehRows);
      const totalTollSum = dedupedVehRows.reduce((acc, r) => acc + (Number(r.amount) || 0), 0);
      db.prepare('UPDATE vehicles SET total_toll_fee = ? WHERE id = ?').run(totalTollSum, targetVehicle.id);
      targetVehicle.total_toll_fee = totalTollSum;
    } catch (e) { }
  }

  // Force full SQLite WAL checkpoint so data is immediately saved to disk
  try {
    db.pragma('wal_checkpoint(FULL)');
  } catch (e) { }

  // Synchronously persist user, vehicle, allocation, and FASTag transactions to Cloud Supabase
  try {
    let cloudUserId = null;
    if (isNewUser) {
      cloudUserId = await supabaseService.syncUser({ ...targetUser, password: userPasswordHash });
    } else {
      cloudUserId = await supabaseService.syncUser(targetUser);
    }
    console.log(`[Excel Import Log] Cloud User Synced: "${targetUser.name}" (${targetUser.email}) -> Cloud User ID: ${cloudUserId || targetUser.id}`);

    const cloudVehId = await supabaseService.syncVehicle(targetVehicle, db);
    console.log(`[Excel Import Log] Cloud Vehicle Synced: "${cleanReg}" -> Cloud Vehicle ID: ${cloudVehId || targetVehicle.id}`);

    await supabaseService.syncVehicleAllocation({
      vehicle_id: targetVehicle.id,
      user_id: targetUser.id,
      registration_no: cleanReg,
      user_phone: targetUser.phone,
      user_email: targetUser.email,
      allocated_by: adminUserId || 1,
      allocation_status: 'ACTIVE',
      notes: 'Allocated via Excel Import'
    });
    console.log(`[Excel Import Log] Cloud Allocation Synced: Vehicle "${cleanReg}" -> User "${targetUser.name}"`);

    if (importedDateSet.size > 0) {
      try {
        const datesArr = Array.from(importedDateSet);
        const importedTxnArr = txsToSync.map(t => String(t.transaction_id || '').trim()).filter(Boolean);
        if (importedTxnArr.length > 0) {
          await supabaseService.query(`
            DELETE FROM fastag_transactions
            WHERE UPPER(REPLACE(REPLACE(TRIM(vehicle_registration_no), '-', ''), ' ', '')) = $1
              AND substring(crossing_time::text from 1 for 10) = ANY($2::text[])
              AND transaction_id != ALL($3::text[])
          `, [cleanReg, datesArr, importedTxnArr]);
        } else {
          await supabaseService.query(`
            DELETE FROM fastag_transactions
            WHERE UPPER(REPLACE(REPLACE(TRIM(vehicle_registration_no), '-', ''), ' ', '')) = $1
              AND (route_id IS NOT NULL OR transaction_id LIKE 'TXN-FTG-%')
              AND substring(crossing_time::text from 1 for 10) = ANY($2::text[])
          `, [cleanReg, datesArr]);
        }
      } catch (cleanErr) { }
    }

    if (txsToSync.length > 0) {
      await supabaseService.syncFastagTransactionsBatch(txsToSync);
      console.log(`[Excel Import Log] Cloud FASTag Synced: ${txsToSync.length} transactions for Vehicle "${cleanReg}"`);
    }
  } catch (syncErr) {
    console.error(`[Excel Import Warning] Supabase sync issue for ${cleanReg}:`, syncErr.message);
  }

  return {
    user: targetUser,
    vehicle: targetVehicle,
    transactionsCount: createdTxnsCount
  };
}

// ---------------- EXCEL IMPORT: USER + VEHICLE + FASTAG TRANSACTIONS (SINGLE OR MULTI-FILE BATCH) ---------------- //
app.post('/api/fleet/import-excel', authenticateToken, requireAdmin, async (req, res) => {
  const isBatch = Array.isArray(req.body.items) || Array.isArray(req.body);
  const items = isBatch ? (Array.isArray(req.body.items) ? req.body.items : req.body) : [req.body];

  if (!items || items.length === 0) {
    return res.status(400).json({ error: 'No Excel file data received.' });
  }

  console.log(`>>> [Excel Import Batch] Starting import for ${items.length} file(s)...`);

  try {
    const results = [];
    const errors = [];
    let totalTxns = 0;
    const vehicleRegs = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        console.log(`[Excel Import Batch] Processing item ${i + 1}/${items.length}: Truck "${item.truckNumber}", Customer "${item.customerName}"`);
        const result = await processSingleFleetImport(item, req.user?.id);
        results.push(result);
        totalTxns += result.transactionsCount || 0;
        if (result.vehicle?.registration_no && !vehicleRegs.includes(result.vehicle.registration_no)) {
          vehicleRegs.push(result.vehicle.registration_no);
        }
      } catch (err) {
        console.error(`[Excel Import Batch Error] Item ${i + 1} (${item.truckNumber || item.customerName}):`, err.message);
        errors.push(`Item ${i + 1} (${item.truckNumber || item.customerName || 'Unknown'}): ${err.message}`);
      }
    }

    // Full WAL checkpoint after entire batch
    try {
      db.pragma('wal_checkpoint(FULL)');
    } catch (e) { }

    console.log(`>>> [Excel Import Batch Complete] Processed ${items.length} file(s): ${results.length} succeeded, ${errors.length} failed, ${totalTxns} FASTag transactions recorded.`);

    if (results.length === 0) {
      return res.status(400).json({ error: 'Failed to import files: ' + errors.join('; ') });
    }

    if (!isBatch && results.length === 1) {
      return res.json({
        success: true,
        user: results[0].user,
        vehicle: results[0].vehicle,
        transactionsCount: results[0].transactionsCount,
        message: `Successfully imported Excel! User "${results[0].user.name}" created, Vehicle "${results[0].vehicle.registration_no}" allocated, and ${results[0].transactionsCount} FASTag toll transactions recorded.`
      });
    }

    return res.json({
      success: true,
      batch: true,
      filesCount: items.length,
      successCount: results.length,
      errorCount: errors.length,
      vehiclesCreated: vehicleRegs.length,
      vehicles: vehicleRegs,
      totalTransactions: totalTxns,
      errors: errors.length > 0 ? errors : undefined,
      message: `Successfully imported ${results.length} of ${items.length} Excel file(s)! Allocated ${vehicleRegs.length} vehicle(s) (${vehicleRegs.join(', ')}), and ${totalTxns} FASTag transactions recorded.`
    });
  } catch (err) {
    console.error('Fleet Excel Import Error:', err);
    res.status(500).json({ error: 'Failed to process Excel import: ' + err.message });
  }
});

// QUICK VEHICLE ROUTE UPDATE (Inline Edit for Timing, Tolls, Stops)
app.put('/api/vehicles/:id/quick-route', authenticateToken, requireAdmin, (req, res) => {
  const vehicleId = req.params.id;
  const { start_trip_time, end_trip_time, total_toll_fee, stoppages_count, total_distance_km } = req.body;

  try {
    // 1. Always update vehicles table directly
    db.prepare(`
      UPDATE vehicles
      SET 
        start_trip_time = COALESCE(?, start_trip_time),
        end_trip_time = COALESCE(?, end_trip_time),
        total_toll_fee = COALESCE(?, total_toll_fee),
        stoppages_count = COALESCE(?, stoppages_count),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      start_trip_time || null,
      end_trip_time || null,
      total_toll_fee !== undefined ? Number(total_toll_fee) : null,
      stoppages_count !== undefined ? Number(stoppages_count) : null,
      vehicleId
    );

    // 2. Find active route for this vehicle
    const activeRoute = db.prepare('SELECT * FROM routes WHERE vehicle_id = ? AND is_active = 1').get(vehicleId);

    if (activeRoute) {
      db.prepare(`
        UPDATE routes 
        SET 
          start_trip_time = COALESCE(?, start_trip_time),
          end_trip_time = COALESCE(?, end_trip_time),
          total_distance_km = COALESCE(?, total_distance_km),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(start_trip_time || null, end_trip_time || null, total_distance_km ? Number(total_distance_km) : null, activeRoute.id);

      // If total_toll_fee provided, update manual tolls on that route
      if (total_toll_fee !== undefined && total_toll_fee !== null) {
        const fee = Number(total_toll_fee);
        const existingToll = db.prepare('SELECT id FROM manual_toll_gates WHERE route_id = ? LIMIT 1').get(activeRoute.id);
        if (existingToll) {
          db.prepare('UPDATE manual_toll_gates SET charges = ? WHERE id = ?').run(fee, existingToll.id);
        } else {
          db.prepare(`
            INSERT INTO manual_toll_gates (route_id, name, lat, lng, charges, toll_type)
            VALUES (?, 'FASTag Commercial Plaza', ?, ?, ?, 'FASTag ETC Commercial Gate')
          `).run(activeRoute.id, activeRoute.start_lat, activeRoute.start_lng, fee);
        }
      }
    }

    res.json({ success: true, message: 'Vehicle route parameters updated successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update quick route parameters: ' + err.message });
  }
});

// STANDALONE SAVE CORRIDOR ENDPOINT (For Excel Imported & Draggable Routes - Immortal & Permanent)
app.post('/api/routes/save-corridor', authenticateToken, requireAdmin, async (req, res) => {
  const {
    route_name,
    start_location_name,
    start_address,
    start_lat,
    start_lng,
    end_location_name,
    end_address,
    end_lat,
    end_lng,
    total_distance_km,
    estimated_travel_time_min,
    overview_polyline,
    waypoints,
    toll_gates,
    as_new
  } = req.body;

  if (!route_name || !start_location_name || !end_location_name) {
    return res.status(400).json({ error: 'Route name, start point, and destination are required' });
  }

  let cleanRouteName = (route_name || '')
    .replace(/^[A-Z0-9]{8,12}:\s*/i, '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const sLoc = (start_location_name || '').replace(/\r?\n/g, ' ').trim();
  const eLoc = (end_location_name || '').replace(/\r?\n/g, ' ').trim();

  const polyStr = typeof overview_polyline === 'string' ? overview_polyline : JSON.stringify(overview_polyline || []);
  const wpJson = typeof waypoints === 'string' ? waypoints : JSON.stringify(waypoints || []);
  const tollJson = typeof toll_gates === 'string' ? toll_gates : JSON.stringify(toll_gates || []);

  try {
    // Match strictly by exact route_name (NEVER by start/end location, so modified/variant routes add cleanly instead of overwriting old routes)
    let existing = db.prepare('SELECT id FROM saved_corridors WHERE LOWER(TRIM(route_name)) = LOWER(TRIM(?))').get(cleanRouteName);

    // If explicitly saving a modified corridor as a brand-new route and same name already exists, auto-number it so old route is untouched
    if (existing && as_new) {
      let counter = 2;
      let candidate = `${cleanRouteName} (${counter})`;
      while (db.prepare('SELECT id FROM saved_corridors WHERE LOWER(TRIM(route_name)) = LOWER(TRIM(?))').get(candidate)) {
        counter++;
        candidate = `${cleanRouteName} (${counter})`;
      }
      cleanRouteName = candidate;
      existing = null;
    }

    let corridorId;

    if (existing) {
      db.prepare(`
        UPDATE saved_corridors 
        SET 
          route_name = ?,
          start_location_name = ?, start_address = ?, start_lat = ?, start_lng = ?,
          end_location_name = ?, end_address = ?, end_lat = ?, end_lng = ?,
          total_distance_km = ?, estimated_travel_time_min = ?,
          overview_polyline = ?, waypoints_json = ?, toll_gates_json = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        cleanRouteName,
        sLoc, start_address || '', start_lat, start_lng,
        eLoc, end_address || '', end_lat, end_lng,
        total_distance_km || 0, estimated_travel_time_min || 0,
        polyStr, wpJson, tollJson,
        existing.id
      );
      corridorId = existing.id;
    } else {
      const info = db.prepare(`
        INSERT INTO saved_corridors (
          route_name, start_location_name, start_address, start_lat, start_lng,
          end_location_name, end_address, end_lat, end_lng,
          total_distance_km, estimated_travel_time_min,
          overview_polyline, waypoints_json, toll_gates_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        cleanRouteName, sLoc, start_address || '', start_lat, start_lng,
        eLoc, end_address || '', end_lat, end_lng,
        total_distance_km || 0, estimated_travel_time_min || 0,
        polyStr, wpJson, tollJson
      );
      corridorId = info.lastInsertRowid;
    }

    const saved = db.prepare('SELECT * FROM saved_corridors WHERE id = ?').get(corridorId);
    unhideSavedCorridorName(cleanRouteName);
    try {
      await supabaseService.unhideCorridor(cleanRouteName);
      await supabaseService.syncCorridor(saved);
    } catch (_) { }

    res.status(201).json({ success: true, corridor: saved });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save corridor: ' + err.message });
  }
});

app.put('/api/users/:id', authenticateToken, requireAdmin, async (req, res) => {
  const userId = req.params.id;
  const { name, email, phone, role, status, password, company_name, show_fastag_tab } = req.body;

  const oldUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!oldUser) return res.status(404).json({ error: 'User not found' });

  const cleanPhone = cleanPhoneNumber(phone || '');
  if (phone && phone.trim() && cleanPhone.length !== 10) {
    return res.status(400).json({ error: 'Please enter a valid 10-digit Indian mobile number.' });
  }

  if (cleanPhone) {
    const otherUsers = db.prepare('SELECT id, name, phone FROM users WHERE id != ?').all(userId);
    const duplicatePhoneUser = otherUsers.find(u => u.phone && cleanPhoneNumber(u.phone) === cleanPhone);
    if (duplicatePhoneUser) {
      return res.status(400).json({
        error: 'This phone number is already in use'
      });
    }
  }

  const nextName = name && name.trim() ? name.trim() : oldUser.name;
  const nextEmail = email && email.trim() ? email.toLowerCase().trim() : oldUser.email;
  const nextPhone = cleanPhone
    ? (phone && phone.trim().startsWith('+') ? phone.trim() : `+91 ${cleanPhone}`)
    : (phone !== undefined ? (phone || '') : oldUser.phone);
  const nextRole = role || oldUser.role || 'user';
  const nextStatus = status || oldUser.status || 'active';
  const nextCompany = company_name !== undefined ? company_name : oldUser.company_name;
  const nextShowFastagTab = show_fastag_tab !== undefined
    ? (show_fastag_tab === true || Number(show_fastag_tab) === 1 ? 1 : 0)
    : (oldUser.show_fastag_tab ?? 1);

  try {
    if (password && password.trim() !== '') {
      const hash = bcrypt.hashSync(password, 10);
      db.prepare(`
        UPDATE users SET name = ?, email = ?, phone = ?, role = ?, status = ?, password = ?, company_name = ?, show_fastag_tab = ? WHERE id = ?
      `).run(nextName, nextEmail, nextPhone, nextRole, nextStatus, hash, nextCompany || null, nextShowFastagTab, userId);
    } else {
      db.prepare(`
        UPDATE users SET name = ?, email = ?, phone = ?, role = ?, status = ?, company_name = ?, show_fastag_tab = ? WHERE id = ?
      `).run(nextName, nextEmail, nextPhone, nextRole, nextStatus, nextCompany || null, nextShowFastagTab, userId);
    }

    const fullUpdated = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (fullUpdated) {
      await supabaseService.syncUser({ ...fullUpdated, previousEmail: oldUser.email });
    }

    const updated = db.prepare('SELECT id, name, email, phone, role, status, avatar_color, company_name, COALESCE(show_fastag_tab, 1) as show_fastag_tab, created_at FROM users WHERE id = ?').get(userId);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update user: ' + err.message });
  }
});

// Quick ON/OFF toggle for showing FASTag tab in a user's login (Admin Only)
app.patch('/api/users/:id/fastag-tab', authenticateToken, requireAdmin, async (req, res) => {
  const userId = req.params.id;
  const { show_fastag_tab } = req.body || {};
  const oldUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!oldUser) return res.status(404).json({ error: 'User not found' });

  const nextVal = show_fastag_tab === true || Number(show_fastag_tab) === 1 ? 1 : 0;
  try {
    db.prepare('UPDATE users SET show_fastag_tab = ? WHERE id = ?').run(nextVal, userId);
    const fullUpdated = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (fullUpdated) {
      try {
        await supabaseService.syncUser({ ...fullUpdated, previousEmail: oldUser.email });
      } catch (_) {}
    }
    res.json({ id: Number(userId), show_fastag_tab: nextVal });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update FASTag tab visibility: ' + err.message });
  }
});

async function deleteUserById(userId, currentAdminId) {
  if (parseInt(userId) === parseInt(currentAdminId)) {
    return;
  }

  // 1. Find all vehicles assigned or allocated to this user
  let userVehicles = [];
  try {
    userVehicles = db.prepare(`
      SELECT DISTINCT id FROM vehicles WHERE assigned_user_id = ?
      UNION
      SELECT DISTINCT vehicle_id AS id FROM vehicle_allocations WHERE user_id = ?
    `).all(userId, userId);
  } catch (err) {
    console.error(`[Delete User] Error querying vehicles for user ${userId}:`, err.message);
  }

  // 2. Permanently delete all vehicles belonging to this user
  for (const veh of userVehicles) {
    if (veh && veh.id) {
      try {
        console.log(`[Delete User] Deleting vehicle ID ${veh.id} belonging to user ID ${userId}...`);
        await deleteVehicleById(veh.id);
      } catch (vErr) {
        console.error(`[Delete User] Error deleting vehicle ${veh.id} for user ${userId}:`, vErr.message);
      }
    }
  }

  // 3. Delete user logins, allocations, user record from SQLite
  db.prepare('DELETE FROM user_logins WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM vehicle_allocations WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);

  // 4. Delete user and any associated vehicles in Supabase
  await supabaseService.deleteUser(userId);
  console.log(`[Delete User] Successfully deleted user ID ${userId} and all associated vehicles.`);
}

app.delete('/api/users/:id', authenticateToken, requireAdmin, async (req, res) => {
  const userId = req.params.id;
  if (parseInt(userId) === req.user.id) {
    return res.status(400).json({ error: 'Cannot delete the currently signed-in admin account.' });
  }
  try {
    await deleteUserById(userId, req.user.id);
    res.json({ message: 'User and associated vehicle(s) deleted successfully.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete user: ' + err.message });
  }
});

// Bulk Delete Users (Admin Only)
app.post('/api/users/bulk-delete', authenticateToken, requireAdmin, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }
  try {
    let count = 0;
    for (const userId of ids) {
      if (parseInt(userId) !== parseInt(req.user.id)) {
        await deleteUserById(userId, req.user.id);
        count++;
      }
    }
    res.json({ message: `Successfully deleted ${count} users and their associated vehicles.` });
  } catch (err) {
    res.status(500).json({ error: 'Failed to bulk delete users: ' + err.message });
  }
});

// ---------------- GOOGLE MAPS & ROUTE PLANNING ---------------- //

// ---------------- REAL-TIME LOCATION SEARCH & GEOCODING ---------------- //

const LOCAL_AREAS_DATABASE = [
  // --- RAIGARH COMPREHENSIVE LOCAL STREETS, COLONIES, CHOWKS & INDUSTRIAL HUBS ---
  { name: 'Boirdadar Chowk, Raigarh', address: 'Boirdadar Main Road, Raigarh, Chhattisgarh 496001', lat: 21.8845, lng: 83.3850, category: 'Residential & Commercial' },
  { name: 'Boirdadar Colony / Stadium Area, Raigarh', address: 'Boirdadar Residential Colony, Raigarh, Chhattisgarh 496001', lat: 21.8810, lng: 83.3820, category: 'Colony' },
  { name: 'Kirodimal Nagar, Raigarh', address: 'Kirodimal Nagar, Near Station, Raigarh, Chhattisgarh 496001', lat: 21.9272, lng: 83.3321, category: 'Township & Hub' },
  { name: 'Kirodimal Industrial Belt, Raigarh', address: 'Kirodimal Industrial Complex, Raigarh, Chhattisgarh 496001', lat: 21.9310, lng: 83.3380, category: 'Industrial Zone' },
  { name: 'Dhimrapur Chowk & Market, Raigarh', address: 'Dhimrapur Chowk, Dhimrapur Road, Raigarh, Chhattisgarh 496001', lat: 21.9080, lng: 83.3980, category: 'Commercial Chowk' },
  { name: 'Chakradhar Nagar, Raigarh', address: 'Near District Collectorate, Chakradhar Nagar, Raigarh, Chhattisgarh 496001', lat: 21.9020, lng: 83.4110, category: 'Administrative Hub' },
  { name: 'Transport Nagar, Kotra Road, Raigarh', address: 'Transport Nagar, Kotra Road Freight Terminal, Raigarh, Chhattisgarh 496001', lat: 21.8950, lng: 83.3750, category: 'Logistics Hub' },
  { name: 'Kotra Road Commercial Belt, Raigarh', address: 'Kotra Road, Raigarh, Chhattisgarh 496001', lat: 21.8910, lng: 83.3680, category: 'Commercial Area' },
  { name: 'Patrapali / Jindal Steel & Power Gate, Raigarh', address: 'Jindal Industrial Complex Gate 1, Patrapali, Raigarh, Chhattisgarh 496001', lat: 21.9320, lng: 83.3650, category: 'Industrial Plant' },
  { name: 'Raigarh Railway Station Road', address: 'Station Road, Ganj Mandi, Raigarh, Chhattisgarh 496001', lat: 21.8976, lng: 83.3965, category: 'Transit Hub' },
  { name: 'Kotwali Chowk & Main Market, Raigarh', address: 'Kotwali Chowk, Sadar Bazar Road, Raigarh, Chhattisgarh 496001', lat: 21.8990, lng: 83.4020, category: 'Main Market' },
  { name: 'Gora Area & Satti Mandir, Raigarh', address: 'Gora Chowk, Raigarh, Chhattisgarh 496001', lat: 21.8850, lng: 83.4120, category: 'Local Area' },
  { name: 'Taraimal Industrial Belt, Raigarh', address: 'Taraimal Industrial Estate, Gharghoda Highway, Raigarh, Chhattisgarh 496107', lat: 22.0200, lng: 83.2700, category: 'Industrial Hub' },
  { name: 'Punjipathra Industrial Estate, Raigarh', address: 'Punjipathra Industrial Area, NH 49 / SH, Raigarh, Chhattisgarh 496107', lat: 22.0850, lng: 83.2950, category: 'Heavy Freight Area' },
  { name: 'Tamnar Coal Logistics Corridor, Raigarh', address: 'Tamnar Freight Route, Jindal Thermal Hub, Raigarh, Chhattisgarh 496108', lat: 22.1550, lng: 83.4500, category: 'Coal Logistics Hub' },
  { name: 'Gharghoda Transport Junction, Raigarh', address: 'Gharghoda Main Road, Raigarh District, Chhattisgarh 496111', lat: 22.1670, lng: 83.3450, category: 'Highway Junction' },
  { name: 'Kharsia Highway Bypass & Freight Yard', address: 'Kharsia NH 49 Bypass, Raigarh District, Chhattisgarh 496661', lat: 21.9980, lng: 83.1250, category: 'Highway Bypass' },
  { name: 'Sarangarh Road Bypass Chowk, Raigarh', address: 'Sarangarh Road Junction, Raigarh, Chhattisgarh 496001', lat: 21.8750, lng: 83.3790, category: 'Bypass Junction' },
  { name: 'Sanjay Complex & Bus Terminal, Raigarh', address: 'Sanjay Market, City Bus Terminal, Raigarh, Chhattisgarh 496001', lat: 21.8940, lng: 83.3910, category: 'Bus Terminal' },
  { name: 'Kewdabadi Bus Stand Road, Raigarh', address: 'Kewdabadi Main Road, Raigarh, Chhattisgarh 496001', lat: 21.8920, lng: 83.4050, category: 'Commercial Street' },
  { name: 'Chandni Chowk, Raigarh', address: 'Chandni Chowk, Near City Center, Raigarh, Chhattisgarh 496001', lat: 21.9010, lng: 83.3995, category: 'Commercial Chowk' },
  { name: 'Bhagwanpur Chowk & Industrial Area, Raigarh', address: 'Bhagwanpur Industrial Area, Raigarh, Chhattisgarh 496001', lat: 21.9150, lng: 83.3850, category: 'Industrial Area' },
  { name: 'Jagatpur & Kabir Chowk, Raigarh', address: 'Kabir Chowk, Jagatpur Road, Raigarh, Chhattisgarh 496001', lat: 21.8890, lng: 83.3980, category: 'Local Area' },
  { name: 'Dharamjaigarh State Highway Junction', address: 'Dharamjaigarh Main Road, Raigarh District, Chhattisgarh 496116', lat: 22.4680, lng: 83.1700, category: 'Logistics Link' },

  // --- RAIPUR COMPREHENSIVE LOCAL STREETS & HUBS ---
  { name: 'Tatibandh Chowk (GE Road), Raipur', address: 'Tatibandh Chowk, GE Road, Raipur, Chhattisgarh 492099', lat: 21.2580, lng: 81.5645, category: 'Major Highway Hub' },
  { name: 'Rawabhata Transport Nagar, Raipur', address: 'Rawabhata Transport Nagar, Bilaspur Road, Raipur, Chhattisgarh 493221', lat: 21.3250, lng: 81.6420, category: 'Logistics Hub' },
  { name: 'Urla Industrial Complex (Phase 1 & 2), Raipur', address: 'Urla Industrial Area, Raipur, Chhattisgarh 492003', lat: 21.3120, lng: 81.5890, category: 'Industrial Zone' },
  { name: 'Siltara Industrial Area (Phase 1 & 2), Raipur', address: 'Siltara Industrial Zone, NH 30, Raipur, Chhattisgarh 493111', lat: 21.3780, lng: 81.6850, category: 'Heavy Industrial Belt' },
  { name: 'Bhanpuri Logistics Bypass, Raipur', address: 'Bhanpuri Chowk, Ring Road 2, Raipur, Chhattisgarh 493221', lat: 21.2990, lng: 81.6400, category: 'Ring Road Bypass' },
  { name: 'Jaistambh Chowk & Malviya Road, Raipur', address: 'Jaistambh Chowk, Malviya Road, Raipur, Chhattisgarh 492001', lat: 21.2497, lng: 81.6300, category: 'City Center' },
  { name: 'Pandri Cloth Market & Bus Stand, Raipur', address: 'Pandri Commercial Complex, Raipur, Chhattisgarh 492004', lat: 21.2610, lng: 81.6520, category: 'Commercial Center' },
  { name: 'Telibandha / Marine Drive, Raipur', address: 'Telibandha Main Road, Raipur, Chhattisgarh 492006', lat: 21.2360, lng: 81.6700, category: 'Urban Hub' },
  { name: 'Naya Raipur (Atal Nagar) Sector 24', address: 'Sector 24, Atal Nagar, Naya Raipur, Chhattisgarh 492018', lat: 21.1610, lng: 81.7870, category: 'Government & Freight' },
  { name: 'Sarona AIIMS Chowk, Raipur', address: 'GE Road, Sarona, Raipur, Chhattisgarh 492099', lat: 21.2480, lng: 81.5810, category: 'Chowk' },

  // --- BILASPUR COMPREHENSIVE LOCAL STREETS & HUBS ---
  { name: 'Tifra Transport Nagar, Bilaspur', address: 'Transport Nagar, Tifra, Bilaspur, Chhattisgarh 495001', lat: 22.0620, lng: 82.1150, category: 'Logistics Hub' },
  { name: 'Vyapar Vihar Commercial Hub, Bilaspur', address: 'Vyapar Vihar Trade Complex, Bilaspur, Chhattisgarh 495004', lat: 22.0780, lng: 82.1480, category: 'Wholesale Trade Hub' },
  { name: 'Sirgitti Industrial Area, Bilaspur', address: 'Sirgitti Industrial Estate, Bilaspur, Chhattisgarh 495004', lat: 22.0350, lng: 82.1280, category: 'Industrial Zone' },
  { name: 'Bilaspur Railway Station Road (Torwa)', address: 'Railway Station Road, Torwa, Bilaspur, Chhattisgarh 495004', lat: 22.0750, lng: 82.1700, category: 'Transit Hub' },
  { name: 'Chakarbhatha Airport & Freight Zone, Bilaspur', address: 'Bilaspur Airport Road, Chakarbhatha, Chhattisgarh 495220', lat: 21.9880, lng: 82.1110, category: 'Airport & Cargo' },
  { name: 'Mangla Chowk & Ring Road 2, Bilaspur', address: 'Mangla Chowk, Ring Road 2, Bilaspur, Chhattisgarh 495001', lat: 22.0950, lng: 82.1250, category: 'Ring Road Chowk' },
  { name: 'High Court Bodri Area, Bilaspur', address: 'Raipur Road, Bodri, Bilaspur, Chhattisgarh 495220', lat: 22.0150, lng: 82.1200, category: 'Highway Link' },

  // --- DURG, BHILAI, KORBA & REGIONAL HUBS ---
  { name: 'Bhilai Steel Plant Main Gate (Sector 1)', address: 'BSP Main Gate, Sector 1, Bhilai, Chhattisgarh 490001', lat: 21.2050, lng: 81.3900, category: 'Heavy Industrial Plant' },
  { name: 'Hathkhoj Transport Nagar, Bhilai', address: 'Hathkhoj Industrial Estate, Bhilai, Chhattisgarh 490026', lat: 21.2350, lng: 81.3750, category: 'Logistics Hub' },
  { name: 'Durg Railway Station / Bus Stand Road', address: 'Station Road, Durg, Chhattisgarh 491001', lat: 21.1920, lng: 81.2820, category: 'Transit Hub' },
  { name: 'Korba Transport Nagar', address: 'Transport Nagar, Korba, Chhattisgarh 495677', lat: 22.3595, lng: 82.7501, category: 'Logistics Hub' },
  { name: 'BALCO Township & Smelter, Korba', address: 'Bharat Aluminium Co., Korba, Chhattisgarh 495684', lat: 22.4050, lng: 82.7650, category: 'Industrial Plant' },
  { name: 'NTPC Jamnipali Power Hub, Korba', address: 'NTPC Super Thermal, Jamnipali, Korba, Chhattisgarh 495450', lat: 22.3850, lng: 82.6850, category: 'Power Hub' },
  { name: 'Jharsuguda Industrial Corridor (Vedanta Gate)', address: 'Vedanta Smelter Road, Jharsuguda, Odisha 768201', lat: 21.8550, lng: 84.0050, category: 'Industrial Corridor' },
  { name: 'Sambalpur Ainthapali Bus Terminal & Bypass', address: 'Ainthapali Chowk, NH 53 Bypass, Sambalpur, Odisha 768004', lat: 21.4920, lng: 83.9850, category: 'Highway Bypass' },
  { name: 'Nagpur Wadi Transport Nagar', address: 'Wadi Transport Nagar, Amravati Road, Nagpur, Maharashtra 440023', lat: 21.1458, lng: 79.0182, category: 'Central Freight Hub' },
  { name: 'Mumbai CST Freight Depot', address: 'Fort, Mumbai, Maharashtra 400001', lat: 18.9401, lng: 72.8347, category: 'Freight Depot' },
  { name: 'Navi Mumbai APMC Terminal', address: 'APMC Market, Sector 19, Vashi, Navi Mumbai, Maharashtra 400703', lat: 19.0760, lng: 73.0077, category: 'Logistics Terminal' },
  { name: 'Delhi Sanjay Gandhi Transport Nagar (SGTN)', address: 'GT Karnal Road, SGTN, Delhi 110042', lat: 28.7490, lng: 77.1350, category: 'National Freight Hub' }
];

app.get('/api/locations/search', async (req, res) => {
  const query = (req.query.q || '').toString().trim();
  if (!query) {
    return res.json(LOCAL_AREAS_DATABASE.slice(0, 10));
  }

  const qLower = query.toLowerCase();
  const searchTokens = qLower.split(/[\s,]+/).filter(t => t.length > 0);
  const results = [];
  const seen = new Set();

  // Helper: Strict India Boundary and Identity Verification (Lat: 6.5 to 37.5, Lng: 68.0 to 97.5)
  const isStrictlyIndia = (lat, lng, country = '', countryCode = '') => {
    if (typeof lat !== 'number' || typeof lng !== 'number' || isNaN(lat) || isNaN(lng)) return false;
    // Bounding Box of India
    if (lat < 6.5 || lat > 37.5 || lng < 68.0 || lng > 97.5) return false;
    if (countryCode && countryCode.toLowerCase() !== 'in') return false;
    if (country) {
      const c = country.toLowerCase();
      // Must NOT be foreign country
      if (!c.includes('india') && !c.includes('bharat')) return false;
    }
    return true;
  };

  // 1. High-precision multi-token local street & area matching (Raigarh, Raipur, Bilaspur, Delhi, Mumbai, etc.)
  LOCAL_AREAS_DATABASE.forEach(hub => {
    const targetText = `${hub.name} ${hub.address} ${hub.category || ''}`.toLowerCase();

    const allTokensMatch = searchTokens.every(tok => targetText.includes(tok));
    const anyTokenMatch = searchTokens.some(tok => tok.length >= 3 && targetText.includes(tok));

    if (allTokensMatch || (searchTokens.length === 1 && anyTokenMatch)) {
      const key = `${hub.lat.toFixed(3)},${hub.lng.toFixed(3)}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push(hub);
      }
    }
  });

  // 2. Parallel Search: Bounded Photon (India Bbox: 68.1,6.5,97.4,37.5) AND Nominatim (countrycodes=in)
  const [photonRes, nomRes] = await Promise.allSettled([
    // Photon with explicit India bbox
    fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&bbox=68.1,6.5,97.4,37.5&limit=10`, {
      headers: { 'User-Agent': 'GpsTrackX-Fleet-App/1.0' },
      signal: AbortSignal.timeout(2200)
    }).then(r => r.ok ? r.json() : null).catch(() => null),

    // Nominatim strictly filtered by countrycodes=in
    fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&limit=10&countrycodes=in&addressdetails=1`, {
      headers: { 'User-Agent': 'GpsTrackX-Fleet-App/1.0 (contact@gpstrackx.com)' },
      signal: AbortSignal.timeout(2200)
    }).then(r => r.ok ? r.json() : null).catch(() => null)
  ]);

  // Process Photon results (with strict India filter)
  if (photonRes.status === 'fulfilled' && photonRes.value && photonRes.value.features) {
    photonRes.value.features.forEach(f => {
      const coords = f.geometry?.coordinates;
      if (!coords || coords.length < 2) return;
      const lat = parseFloat(coords[1].toFixed(6));
      const lng = parseFloat(coords[0].toFixed(6));
      const props = f.properties || {};

      if (!isStrictlyIndia(lat, lng, props.country, props.countrycode)) return;

      const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
      if (!seen.has(key)) {
        seen.add(key);
        const title = props.name || query;
        const contextParts = [props.street, props.district, props.city, props.state, 'India'].filter(Boolean);
        const address = contextParts.length > 0 ? contextParts.join(', ') : 'India';

        results.push({
          name: `${title}${props.city ? ', ' + props.city : (props.state ? ', ' + props.state : '')}`,
          address: address,
          lat,
          lng,
          category: props.osm_value || 'Locality'
        });
      }
    });
  }

  // Process Nominatim results (with strict India filter)
  if (nomRes.status === 'fulfilled' && Array.isArray(nomRes.value)) {
    nomRes.value.forEach(item => {
      const lat = parseFloat(parseFloat(item.lat).toFixed(6));
      const lng = parseFloat(parseFloat(item.lon).toFixed(6));
      const countryCode = item.address?.country_code || 'in';
      const country = item.address?.country || 'India';

      if (!isStrictlyIndia(lat, lng, country, countryCode)) return;

      const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
      if (!seen.has(key)) {
        seen.add(key);
        const parts = (item.display_name || '').split(',');
        const primaryName = parts[0].trim();
        const restAddress = parts.slice(1, 4).join(',').trim();

        results.push({
          name: primaryName,
          address: restAddress ? `${restAddress}, India` : (item.display_name || 'India'),
          lat,
          lng,
          category: item.type || 'Location'
        });
      }
    });
  }

  res.json(results.slice(0, 15));
});

// Same-origin CORS-safe Map Tile Proxy for High-Resolution Vehicle Screenshot Capture
app.get('/api/maps/tile-proxy', (req, res) => {
  const z = parseInt(String(req.query.z || ''), 10);
  const x = parseInt(String(req.query.x || ''), 10);
  const y = parseInt(String(req.query.y || ''), 10);
  const lyrsRaw = String(req.query.lyrs || 'm').trim();
  const lyrs = ['m', 'y', 'p', 's', 'h'].includes(lyrsRaw) ? lyrsRaw : 'm';

  if (isNaN(z) || isNaN(x) || isNaN(y) || z < 0 || z > 20 || x < 0 || y < 0) {
    return res.status(400).send('Invalid tile coordinates');
  }

  const https = require('https');
  const sub = `mt${(Math.abs(x + y)) % 4}`;
  const tileUrl = `https://${sub}.google.com/vt/lyrs=${lyrs}&x=${x}&y=${y}&z=${z}`;

  const proxyReq = https.get(tileUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 }, (tileRes) => {
    if (tileRes.statusCode !== 200) {
      res.status(tileRes.statusCode || 502).end();
      tileRes.resume();
      return;
    }
    res.setHeader('Content-Type', tileRes.headers['content-type'] || 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Access-Control-Allow-Origin', '*');
    tileRes.pipe(res);
  });

  proxyReq.on('error', () => {
    if (!res.headersSent) res.status(502).end();
  });
  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    if (!res.headersSent) res.status(504).end();
  });
});

// Calculate alternative routes (Admin Only)
app.post('/api/routes/calculate', authenticateToken, requireAdmin, async (req, res) => {
  const { origin, destination, waypoints = [], manualTolls = [] } = req.body;

  if (!origin || !destination || origin.lat == null || destination.lat == null) {
    return res.status(400).json({ error: 'Origin and Destination with valid latitude and longitude are required.' });
  }

  // Retrieve Google Maps API key from settings or environment
  const keySetting = db.prepare("SELECT value FROM settings WHERE key = 'google_maps_api_key'").get();
  const apiKey = (keySetting && keySetting.value) || process.env.GOOGLE_MAPS_API_KEY || '';

  try {
    const alternativeRoutes = await planAlternativeRoutes({
      origin,
      destination,
      waypoints,
      manualTolls,
      googleApiKey: apiKey
    });

    res.json({
      routes: alternativeRoutes,
      meta: {
        origin,
        destination,
        waypointsCount: waypoints.length,
        manualTollsCount: manualTolls.length,
        usedGoogleMapsKey: Boolean(apiKey && apiKey.trim())
      }
    });
  } catch (err) {
    console.error('[Route Calculate Error]', err);
    res.status(500).json({ error: 'Failed to calculate route: ' + err.message });
  }
});

function normalizeRouteDateToYMD(val) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const localToday = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  };
  if (!val) return localToday();
  const s = String(val).trim().split('T')[0].split(' ')[0];
  const sep = s.includes('-') ? '-' : (s.includes('/') ? '/' : (s.includes('.') ? '.' : null));
  if (sep) {
    const rawParts = s.split(sep).map(p => p.trim());
    const nums = rawParts.map(p => parseInt(p, 10));
    if (nums.length === 3 && nums.every(n => !isNaN(n))) {
      if (rawParts[0].length === 4) {
        return `${nums[0]}-${pad2(nums[1])}-${pad2(nums[2])}`;
      }
      const yr = nums[2] < 100 ? 2000 + nums[2] : nums[2];
      let day = nums[0];
      let month = nums[1];
      if (month > 12 && day <= 12) {
        day = nums[1];
        month = nums[0];
      }
      return `${yr}-${pad2(month)}-${pad2(day)}`;
    }
  }
  const d = new Date(val);
  if (!isNaN(d.getTime())) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  return localToday();
}

// Generate FASTag toll transactions & bills for manual/planned route tolls (idempotent, never pollutes imported Excel statements)
function generateFastagBillsForRoute({
  routeId,
  vehicle,
  toll_gates,
  trip_date,
  end_trip_date,
  start_trip_time,
  end_trip_time,
  estimated_travel_time_min,
  overview_polyline,
  start_lat,
  start_lng,
  end_lat,
  end_lng,
  total_distance_km,
  is_manual_route,
  axle_type
}) {
  if (!vehicle || !Array.isArray(toll_gates) || toll_gates.length === 0) return;

  try {
    const ftCols = db.prepare('PRAGMA table_info(fastag_transactions)').all().map(c => c.name);
    if (!ftCols.includes('description')) {
      db.exec('ALTER TABLE fastag_transactions ADD COLUMN description TEXT');
    }
  } catch (e) { }

  const effectiveTripDate = normalizeRouteDateToYMD(trip_date);
  const effectiveEndTripDate = end_trip_date ? normalizeRouteDateToYMD(end_trip_date) : effectiveTripDate;
  const cleanReg = normalizeVehicleReg(vehicle.registration_no);
  const existingVehTxs = db.prepare(`
    SELECT transaction_id, vehicle_registration_no, toll_plaza_name, description, amount, crossing_time, route_id, lane_direction, wallet_balance_after
    FROM fastag_transactions
    WHERE UPPER(REPLACE(REPLACE(TRIM(COALESCE(vehicle_registration_no, '')), '-', ''), ' ', '')) = ?
       OR vehicle_id = ?
    ORDER BY id DESC
  `).all(cleanReg, vehicle.id);

  const hasImportedExcelOnDate = existingVehTxs.some(tx => {
    if (tx.route_id != null || String(tx.transaction_id || '').startsWith('TXN-FTG-')) return false;
    const { dateOnly } = parseFastagTimeParts(tx.crossing_time);
    return dateOnly === effectiveTripDate;
  });

  const existingSigs = new Set(existingVehTxs.map(r => buildFastagSignature(r, 'minute')));
  const usedTxnIds = new Set(existingVehTxs.map(r => String(r.transaction_id || '').trim()).filter(Boolean));
  let runningBalance = existingVehTxs[0]?.wallet_balance_after != null
    ? Number(existingVehTxs[0].wallet_balance_after)
    : 15000.0;

  const axleLabelMap = {
    '2-axle': 'Commercial Truck (LCV / 2-Axle)',
    '3-axle': 'Commercial Truck (HCV / 3-Axle Truck)',
    '4-axle': 'Commercial Truck (MAV / 4-Axle)',
    '5-axle': 'Commercial Truck (MAV / 5-Axle)',
    '6-axle': 'Commercial Truck (HCV / 6-Axle)',
    '7-axle-plus': 'Oversized Commercial (7+ Axle)'
  };
  const vehicleClassLabel = axleLabelMap[axle_type] || 'Commercial Truck (HCV / 3-Axle Truck)';
  const validTollsForBills = toll_gates.filter(t => Number(t.charges) > 0 || t.is_manual);
  if (validTollsForBills.length === 0) return;

  // Prepare eligible toll items with resolved tariffs before distance-based scheduling
  const preparedTolls = [];
  for (const t of validTollsForBills) {
    const isManualToll = Boolean(t.is_manual || is_manual_route);
    if (!isManualToll && hasImportedExcelOnDate) {
      continue;
    }
    const lat = Number(t.lat) || Number(start_lat) || 21.25;
    const lng = Number(t.lng) || Number(start_lng) || 81.63;
    const rawPlazaName = String(t.name || '').trim();
    const tariff = fastagService.getTruckTollTariff(lat, lng, rawPlazaName, axle_type || '3-axle');
    const plazaName = rawPlazaName || tariff.officialName;
    const finalAmount = Number(t.charges) > 0 ? Number(t.charges) : tariff.truckRate;
    if (!finalAmount || finalAmount <= 0) continue;

    preparedTolls.push({
      ...t,
      lat,
      lng,
      plazaName,
      finalAmount,
      tariff,
      isManualToll
    });
  }
  if (preparedTolls.length === 0) return;

  // Compute realistic crossing timestamps ordered by each toll's route distance inside the trip window
  const scheduledTolls = fastagService.computeDistanceBasedTollTimestamps({
    tolls: preparedTolls,
    overview_polyline,
    start_lat,
    start_lng,
    end_lat,
    end_lng,
    total_distance_km,
    trip_date: effectiveTripDate,
    end_trip_date: effectiveEndTripDate,
    start_trip_time: start_trip_time || '08:00 AM',
    end_trip_time: end_trip_time || null,
    estimated_travel_time_min
  });

  const insertFastagStmt = db.prepare(`
    INSERT INTO fastag_transactions (
      transaction_id, netc_reference_no, tag_id, vehicle_id, vehicle_registration_no,
      vehicle_class, route_id, toll_plaza_name, description, highway_name, lat, lng,
      amount, base_toll_fee, gst_amount, concessionaire_name, gstin,
      lane_direction, payment_status, crossing_time, wallet_balance_before, wallet_balance_after
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  scheduledTolls.forEach((scheduled) => {
    const item = scheduled.toll;
    const crossingTime = scheduled.crossingTime;
    const desc = `FasTag Toll Payment at ${item.plazaName.toUpperCase()}`;

    const candidateSig = buildFastagSignature({
      vehicle_registration_no: vehicle.registration_no,
      crossing_time: crossingTime,
      amount: item.finalAmount,
      toll_plaza_name: item.plazaName,
      description: desc
    }, 'minute');

    if (existingSigs.has(candidateSig)) {
      return;
    }
    existingSigs.add(candidateSig);

    let txnId = fastagService.generateTransactionId(crossingTime);
    while (usedTxnIds.has(txnId)) {
      txnId = fastagService.generateTransactionId(crossingTime);
    }
    usedTxnIds.add(txnId);
    const netcRef = fastagService.generateNetcReference(crossingTime);
    const tagId = fastagService.generateTagId(vehicle.registration_no);
    const balBefore = runningBalance;
    const balAfter = Math.max(0, balBefore - item.finalAmount);
    runningBalance = balAfter;

    insertFastagStmt.run(
      txnId,
      netcRef,
      tagId,
      vehicle.id,
      vehicle.registration_no,
      vehicleClassLabel,
      routeId,
      item.plazaName,
      desc,
      item.highway || item.tariff.highway,
      item.lat,
      item.lng,
      item.finalAmount,
      item.finalAmount,
      0,
      item.tariff.concessionaire,
      item.tariff.gstin,
      item.isManualToll ? 'Manual Route Toll (FASTag ETC)' : 'Lane 04 - Dedicated FASTag ETC',
      'SUCCESS',
      crossingTime,
      balBefore,
      balAfter
    );
  });
}

// ---------------- BATCH IMPORT MULTI-ROW TRIPS FROM EXCEL ---------------- //
// Admin imports Excel with multiple loading/unloading dates, times, and stoppages.
// Creates trip history across one or multiple vehicles with 0 overlap collision errors.
app.post('/api/routes/batch-import-trips', authenticateToken, requireAdmin, async (req, res) => {
  const {
    vehicle_id,
    assigned_user_id,
    route_name,
    start_location_name,
    start_address,
    start_lat,
    start_lng,
    end_location_name,
    end_address,
    end_lat,
    end_lng,
    total_distance_km,
    overview_polyline,
    route_color,
    toll_gates = [],
    alternative_routes = [],
    trips = [],
    is_manual_route,
    axle_type
  } = req.body;

  if (!vehicle_id && !assigned_user_id) {
    return res.status(400).json({ error: 'Please select a User or Target Vehicle.' });
  }
  if (!start_location_name || !end_location_name) {
    return res.status(400).json({ error: 'Origin and destination route points are required.' });
  }
  if (!Array.isArray(trips) || trips.length === 0) {
    return res.status(400).json({ error: 'No trip records found in the uploaded Excel data.' });
  }

  const defaultVehicle = vehicle_id ? db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicle_id) : null;
  const targetUser = assigned_user_id ? db.prepare('SELECT id, name FROM users WHERE id = ?').get(parseInt(assigned_user_id)) : null;

  if (defaultVehicle && assigned_user_id) {
    db.prepare('UPDATE vehicles SET assigned_user_id = ? WHERE id = ?').run(parseInt(assigned_user_id), defaultVehicle.id);
  }

  // Parse polyline coordinates for generating stoppages if needed
  let polylineCoords = [];
  try {
    if (typeof overview_polyline === 'string') {
      if (overview_polyline.startsWith('[')) {
        polylineCoords = JSON.parse(overview_polyline);
      }
    } else if (Array.isArray(overview_polyline)) {
      polylineCoords = overview_polyline;
    }
  } catch (_) { }

  const polylineStr = typeof overview_polyline === 'string' ? overview_polyline : JSON.stringify(overview_polyline || []);
  const tollGatesJson = JSON.stringify(toll_gates || []);
  const altRoutesJson = JSON.stringify(alternative_routes || []);

  // Helper to normalize any date input (YYYY-MM-DD, M/D/YYYY, D/M/YYYY, Excel serial, etc.) to strict YYYY-MM-DD
  function normalizeToYMD(val) {
    if (!val && val !== 0) return '';
    if (val instanceof Date && !isNaN(val.getTime())) {
      const y = val.getFullYear();
      const m = String(val.getMonth() + 1).padStart(2, '0');
      const d = String(val.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    if (typeof val === 'number') {
      if (val > 25569) {
        const d = new Date(Math.round((val - 25569) * 86400 * 1000));
        if (!isNaN(d.getTime())) {
          const y = d.getUTCFullYear();
          const m = String(d.getUTCMonth() + 1).padStart(2, '0');
          const day = String(d.getUTCDate()).padStart(2, '0');
          return `${y}-${m}-${day}`;
        }
      }
    }
    let s = String(val).trim();
    if (!s) return '';
    if (s.includes('T')) s = s.split('T')[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

    const sep = s.includes('/') ? '/' : (s.includes('-') ? '-' : (s.includes('.') ? '.' : null));
    if (sep) {
      const parts = s.split(sep).map(p => p.trim());
      if (parts.length === 3) {
        if (parts[0].length === 4) {
          const mNum = parseInt(parts[1], 10);
          const dNum = parseInt(parts[2], 10);
          if (!isNaN(mNum) && !isNaN(dNum)) {
            return `${parts[0]}-${String(mNum).padStart(2, '0')}-${String(dNum).padStart(2, '0')}`;
          }
        }
        let yr = parts[2];
        if (yr.length === 2) yr = '20' + yr;
        if (yr.length === 4 && /^\d{4}$/.test(yr)) {
          let p0 = parseInt(parts[0], 10);
          let p1 = parseInt(parts[1], 10);
          if (!isNaN(p0) && !isNaN(p1)) {
            let month = p0;
            let day = p1;
            if (p0 > 12) {
              day = p0;
              month = p1;
            }
            return `${yr}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
          }
        }
      }
    }
    return s;
  }

  // Helper to normalize any time input (HH:mm, H:mm, 12hr AM/PM, fraction) to strict HH:mm
  function parseTimeToHHMM(val) {
    if (!val && val !== 0) return '00:00';
    if (val instanceof Date && !isNaN(val.getTime())) {
      return `${String(val.getHours()).padStart(2, '0')}:${String(val.getMinutes()).padStart(2, '0')}`;
    }
    if (typeof val === 'number') {
      let frac = val;
      if (frac > 1) frac = frac - Math.floor(frac);
      if (frac >= 0 && frac <= 1) {
        const sec = Math.round(frac * 86400);
        return `${String(Math.floor(sec / 3600) % 24).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`;
      }
    }
    const s = String(val).trim();
    const match = s.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/i);
    if (match) {
      let h = parseInt(match[1], 10);
      const m = parseInt(match[2], 10);
      const ampm = match[3] ? match[3].toLowerCase() : null;
      if (ampm === 'pm' && h < 12) h += 12;
      if (ampm === 'am' && h === 12) h = 0;
      return `${String(Math.min(23, Math.max(0, h))).padStart(2, '0')}:${String(Math.min(59, Math.max(0, m))).padStart(2, '0')}`;
    }
    return '00:00';
  }

  // Helper to parse interval in milliseconds
  function parseInterval(tripDate, endTripDate, startTime, endTime) {
    const sDate = normalizeToYMD(tripDate);
    const eDate = normalizeToYMD(endTripDate || tripDate) || sDate;
    const sTime = parseTimeToHHMM(startTime || '00:00');
    const eTime = parseTimeToHHMM(endTime || '23:59');

    const [sY, sM, sD] = (sDate || '2026-01-01').split('-').map(Number);
    const [sH, sMin] = (sTime || '00:00').split(':').map(Number);
    let startMs = Date.UTC(sY || 2026, (sM || 1) - 1, sD || 1, sH || 0, sMin || 0, 0);

    const [eY, eM, eD] = (eDate || sDate || '2026-01-01').split('-').map(Number);
    const [eH, eMin] = (eTime || '23:59').split(':').map(Number);
    let endMs = Date.UTC(eY || 2026, (eM || 1) - 1, eD || 1, eH || 0, eMin || 0, 0);

    if (endMs <= startMs && sDate === eDate) {
      endMs += 24 * 60 * 60 * 1000;
    } else if (endMs <= startMs) {
      endMs = startMs + 3600000;
    }

    return { startMs, endMs, sDate, eDate, sTime, eTime };
  }

  // Cache to resolve or auto-create vehicles
  const vehicleMap = new Map(); // cleanReg -> vehicle row
  const acceptedTrips = [];

  for (let idx = 0; idx < trips.length; idx++) {
    const t = trips[idx];
    const rowNum = idx + 1;
    const rawSD = t.start_date || t.startDate || t.loading_date || t.loadingDate || t.date_of_loading || t.dateOfLoading || t.trip_date || t.tripDate || t.from_date || t.date || '';
    const rawED = t.end_date || t.endDate || t.unloading_date || t.unloadingDate || t.date_of_unloading || t.dateOfUnloading || t.end_trip_date || t.to_date || rawSD;
    const rawST = t.loading_time || t.loadingTime || t.loading || t.start_time || t.startTime || t.start_trip_time || t.startTripTime || t.dispatch_time || t.from_time || t.time || '08:00';
    const rawET = t.unloading_time || t.unloadingTime || t.unloading || t.end_time || t.endTime || t.end_trip_time || t.endTripTime || t.arrival_time || t.to_time || '18:00';

    const currentInterval = parseInterval(rawSD, rawED, rawST, rawET);
    const sD = currentInterval.sDate;
    const eD = currentInterval.eDate;
    const sT = currentInterval.sTime;
    const eT = currentInterval.eTime;

    if (!sD) continue; // Skip only if no valid date

    // Determine target vehicle registration for this row
    const rawVeh = t.vehicle_registration_no || t.vehicle_no || t.truck_no || t.truck_number || t.vehicle_number || t.registration_no || t.reg_no || (defaultVehicle ? defaultVehicle.registration_no : '');
    const cleanReg = String(rawVeh || '').trim().toUpperCase();
    if (!cleanReg) continue;

    let targetVeh = vehicleMap.get(cleanReg);
    if (!targetVeh) {
      if (targetUser) {
        targetVeh = db.prepare('SELECT * FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM(?)) AND assigned_user_id = ?').get(cleanReg, targetUser.id);
        if (!targetVeh) {
          targetVeh = db.prepare('SELECT * FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM(?)) AND assigned_user_id IS NULL').get(cleanReg);
          if (targetVeh) {
            db.prepare('UPDATE vehicles SET assigned_user_id = ? WHERE id = ?').run(targetUser.id, targetVeh.id);
            targetVeh.assigned_user_id = targetUser.id;
          }
        }
      }
      if (!targetVeh && defaultVehicle && defaultVehicle.registration_no.toUpperCase() === cleanReg) {
        targetVeh = defaultVehicle;
      }
      if (!targetVeh && !targetUser) {
        targetVeh = db.prepare('SELECT * FROM vehicles WHERE LOWER(TRIM(registration_no)) = LOWER(TRIM(?))').get(cleanReg);
      }
      // If still not found, auto-create the vehicle! (No fake IMEI)
      if (!targetVeh && cleanReg) {
        const newVehInsert = db.prepare(`
          INSERT INTO vehicles (
            registration_no, name_model, vehicle_type, fuel_type, assigned_user_id, status, current_speed, max_speed_limit, current_lat, current_lng, axle_type
          ) VALUES (?, ?, ?, ?, ?, 'stop', 0, 80, ?, ?, '3-Axle Rigid')
        `).run(
          cleanReg,
          `Commercial Truck (${cleanReg})`,
          'Commercial Truck (HCV / 3-Axle Truck)',
          'Diesel',
          targetUser ? targetUser.id : null,
          Number(start_lat || 21.2514),
          Number(start_lng || 81.6296)
        );
        targetVeh = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(newVehInsert.lastInsertRowid);
        if (targetUser) {
          try {
            db.prepare(`
              INSERT INTO vehicle_allocations (vehicle_id, user_id, allocated_by, allocation_status, notes)
              VALUES (?, ?, ?, 'ACTIVE', 'Auto-created via Route Planner Excel')
            `).run(targetVeh.id, targetUser.id, req.user.id);
          } catch (_) { }
        }
        supabaseService.syncVehicle(targetVeh);
      }
      if (targetVeh) vehicleMap.set(cleanReg, targetVeh);
    }

    if (!targetVeh) continue;

    // ACCEPT EVERY ROW (0 Overlap Collisions / No trips skipped as explicitly requested!)
    acceptedTrips.push({
      row: rowNum,
      vehicle: targetVeh,
      vehicle_id: targetVeh.id,
      vehicle_registration_no: targetVeh.registration_no,
      sD,
      eD,
      sT,
      eT,
      stoppages_count: parseInt(t.stoppages_count ?? t.stoppage_count ?? t.stoppage ?? t.stops ?? 0, 10) || 0,
      distance_km: t.distance_km != null ? parseFloat(t.distance_km) : (t.km != null ? parseFloat(t.km) : (t.total_distance_km != null ? parseFloat(t.total_distance_km) : null)),
      duration_min: t.duration_min != null ? parseInt(t.duration_min, 10) : (t.estimated_travel_time_min != null ? parseInt(t.estimated_travel_time_min, 10) : null),
      duration_text: t.duration_text || '',
      interval: currentInterval
    });
  }

  if (acceptedTrips.length === 0) {
    return res.status(400).json({ error: 'No valid trip rows found with date and vehicle in the uploaded Excel.' });
  }

  // Group trips by vehicle_id
  const vehicleTripsMap = new Map();
  for (const item of acceptedTrips) {
    if (!vehicleTripsMap.has(item.vehicle_id)) {
      vehicleTripsMap.set(item.vehicle_id, []);
    }
    vehicleTripsMap.get(item.vehicle_id).push(item);
  }

  const createdRoutes = [];

  const batchTx = db.transaction(() => {
    const insertRouteStmt = db.prepare(`
      INSERT INTO routes (
        vehicle_id, route_name, start_location_name, start_address, start_lat, start_lng,
        end_location_name, end_address, end_lat, end_lng, total_distance_km, estimated_travel_time_min,
        overview_polyline, route_color, waypoints_json, toll_gates_json, alternative_routes_json,
        trip_date, end_trip_date, start_trip_time, end_trip_time, total_toll_fee, stoppages_count, toll_gates_count, is_active,
        vehicle_registration_no, operational_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const [vId, vTrips] of vehicleTripsMap.entries()) {
      const currentVehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vId);
      const vehicleRegNo = (currentVehicle?.registration_no || `TRUCK-${vId}`).trim().toUpperCase();

      // Replace exact duplicate trips for this vehicle only if exact same date & start time are re-imported
      // All other trips across all dates and times are permanently kept without data loss!
      for (const tItem of vTrips) {
        if (tItem.sD && tItem.sT) {
          try {
            db.prepare(`
              DELETE FROM stoppages WHERE route_id IN (
                SELECT id FROM routes 
                WHERE (vehicle_id = ? OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM(?))))
                  AND trip_date = ? AND start_trip_time = ?
              )
            `).run(vId, vehicleRegNo, tItem.sD, tItem.sT);

            db.prepare(`
              DELETE FROM fastag_transactions WHERE route_id IN (
                SELECT id FROM routes 
                WHERE (vehicle_id = ? OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM(?))))
                  AND trip_date = ? AND start_trip_time = ?
              )
            `).run(vId, vehicleRegNo, tItem.sD, tItem.sT);

            db.prepare(`
              DELETE FROM manual_toll_gates WHERE route_id IN (
                SELECT id FROM routes 
                WHERE (vehicle_id = ? OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM(?))))
                  AND trip_date = ? AND start_trip_time = ?
              )
            `).run(vId, vehicleRegNo, tItem.sD, tItem.sT);

            db.prepare(`
              DELETE FROM routes 
              WHERE (vehicle_id = ? OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM(?))))
                AND trip_date = ? AND start_trip_time = ?
            `).run(vId, vehicleRegNo, tItem.sD, tItem.sT);
          } catch (_) { }
        }
      }

      // Mark older routes for this vehicle as inactive (is_active = 0) so the newest trip becomes active
      db.prepare(`
        UPDATE routes SET is_active = 0 
        WHERE vehicle_id = ? OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM(?)))
      `).run(vId, vehicleRegNo);

      // Sort trips chronologically
      vTrips.sort((a, b) => a.interval.startMs - b.interval.startMs);

      vTrips.forEach((tripItem, index) => {
        // The latest trip in the list is marked active (is_active = 1) so live map renders it immediately!
        const isLatest = index === vTrips.length - 1;
        const isActive = isLatest ? 1 : 0;
        const opStatus = isLatest ? (currentVehicle?.status === 'moving' ? 'moving' : 'stop') : 'completed';

        const durationMin = (tripItem.duration_min && Number(tripItem.duration_min) > 0)
          ? Number(tripItem.duration_min)
          : Math.max(15, Math.round((tripItem.interval.endMs - tripItem.interval.startMs) / (60 * 1000)));
        const effectiveDistKm = tripItem.distance_km && Number(tripItem.distance_km) > 0 ? Number(tripItem.distance_km) : (Number(total_distance_km) || 0);

        // Generate stoppages if stoppage count given
        const tripStops = [];
        if (tripItem.stoppages_count > 0) {
          let coordsList = polylineCoords;
          if (!coordsList || coordsList.length <= 1) {
            if (start_lat && end_lat) {
              coordsList = [
                [Number(start_lat), Number(start_lng)],
                [Number(end_lat), Number(end_lng)]
              ];
            }
          }

          for (let sIdx = 0; sIdx < tripItem.stoppages_count; sIdx++) {
            const ratio = (sIdx + 1) / (tripItem.stoppages_count + 1);
            let ptLat = Number(start_lat || 21.25);
            let ptLng = Number(start_lng || 81.56);

            if (coordsList && coordsList.length > 2) {
              const pIdx = Math.min(coordsList.length - 1, Math.max(0, Math.floor(coordsList.length * ratio)));
              ptLat = Array.isArray(coordsList[pIdx]) ? coordsList[pIdx][0] : coordsList[pIdx].lat;
              ptLng = Array.isArray(coordsList[pIdx]) ? coordsList[pIdx][1] : coordsList[pIdx].lng;
            } else if (start_lat && end_lat) {
              ptLat = Number(start_lat) + ratio * (Number(end_lat) - Number(start_lat));
              ptLng = Number(start_lng) + ratio * (Number(end_lng) - Number(start_lng));
            }

            tripStops.push({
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

        let totalTollAmt = 0;
        if (Array.isArray(toll_gates)) {
          toll_gates.forEach(tg => {
            totalTollAmt += Number(tg.charges || tg.truck_rate || 0);
          });
        }

        const resInsert = insertRouteStmt.run(
          vId,
          route_name || `${start_location_name} to ${end_location_name}`,
          start_location_name,
          start_address || '',
          start_lat,
          start_lng,
          end_location_name,
          end_address || '',
          end_lat,
          end_lng,
          effectiveDistKm,
          durationMin,
          polylineStr,
          route_color || '#EF4444',
          JSON.stringify(tripStops),
          tollGatesJson,
          altRoutesJson,
          tripItem.sD,
          tripItem.eD,
          tripItem.sT,
          tripItem.eT,
          totalTollAmt,
          tripItem.stoppages_count,
          toll_gates.length,
          isActive,
          vehicleRegNo,
          opStatus
        );

        const routeId = resInsert.lastInsertRowid;

        // Insert stoppages
        if (tripStops.length > 0) {
          const stopStmt = db.prepare(`
            INSERT INTO stoppages (route_id, sequence_order, name, address, lat, lng, stop_duration_mins)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          tripStops.forEach((w, sIdx) => {
            stopStmt.run(routeId, sIdx + 1, w.name, w.address || '', w.lat, w.lng, w.duration || 15);
          });
        }

        // Insert manual tolls & generate corresponding FASTag toll bills
        if (toll_gates && Array.isArray(toll_gates)) {
          const manualStmt = db.prepare(`
            INSERT INTO manual_toll_gates (route_id, name, lat, lng, charges, toll_type)
            VALUES (?, ?, ?, ?, ?, ?)
          `);
          toll_gates.forEach(t => {
            manualStmt.run(routeId, t.name, t.lat, t.lng, t.charges || 0, t.toll_type || 'FASTag ETC');
          });

          generateFastagBillsForRoute({
            routeId,
            vehicle: currentVehicle,
            toll_gates,
            trip_date: tripItem.sD,
            end_trip_date: tripItem.eD,
            start_trip_time: tripItem.sT,
            end_trip_time: tripItem.eT,
            estimated_travel_time_min: durationMin,
            overview_polyline: polylineStr,
            start_lat,
            start_lng,
            end_lat,
            end_lng,
            total_distance_km: effectiveDistKm,
            is_manual_route: is_manual_route !== undefined ? Boolean(is_manual_route) : toll_gates.some(t => Boolean(t.is_manual)),
            axle_type
          });
        }

        createdRoutes.push({
          id: routeId,
          vehicle_id: vId,
          vehicle_registration_no: vehicleRegNo,
          row: tripItem.row,
          trip_date: tripItem.sD,
          end_trip_date: tripItem.eD,
          start_trip_time: tripItem.sT,
          end_trip_time: tripItem.eT,
          stoppages_count: tripItem.stoppages_count,
          total_distance_km: effectiveDistKm,
          estimated_travel_time_min: durationMin,
          duration_text: tripItem.duration_text || (durationMin ? `${Math.floor(durationMin / 60)} hour ${durationMin % 60} min` : '-'),
          is_active: isActive,
          operational_status: opStatus
        });
      });

      // Update vehicle coordinates, status, toll total, and times from the latest trip
      const latestTrip = vTrips[vTrips.length - 1];
      let vehicleTotalTollFee = Array.isArray(toll_gates)
        ? toll_gates.reduce((s, tg) => s + (Number(tg.charges || tg.truck_rate || 0)), 0)
        : 0;
      try {
        const vFtRows = db.prepare(`
          SELECT * FROM fastag_transactions
          WHERE vehicle_id = ? OR UPPER(REPLACE(REPLACE(TRIM(COALESCE(vehicle_registration_no, '')), '-', ''), ' ', '')) = ?
        `).all(vId, normalizeVehicleReg(vehicleRegNo));
        if (vFtRows.length > 0) {
          vehicleTotalTollFee = deduplicateFastagRows(vFtRows).reduce((s, r) => s + (Number(r.amount) || 0), 0);
        }
      } catch (_) { }
      db.prepare(`
        UPDATE vehicles SET 
          current_lat = ?, 
          current_lng = ?, 
          status = 'stop',
          current_speed = 0,
          start_trip_time = ?,
          end_trip_time = ?,
          total_toll_fee = ?,
          stoppages_count = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        start_lat,
        start_lng,
        latestTrip.sT,
        latestTrip.eT,
        vehicleTotalTollFee,
        latestTrip.stoppages_count,
        vId
      );
    }

    // Save Corridor
    try {
      const cleanCorridorName = (route_name || `${start_location_name} to ${end_location_name}`)
        .replace(/^[A-Z0-9]{8,12}:\s*/i, '')
        .replace(/\r?\n/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const sLoc = (start_location_name || '').replace(/\r?\n/g, ' ').trim();
      const eLoc = (end_location_name || '').replace(/\r?\n/g, ' ').trim();

      const existingCorridor = db.prepare(`
        SELECT id FROM saved_corridors 
        WHERE LOWER(TRIM(route_name)) = LOWER(TRIM(?))
      `).get(cleanCorridorName);

      let savedCorridorRow;
      if (existingCorridor) {
        db.prepare(`
          UPDATE saved_corridors SET
            route_name = ?,
            start_location_name = ?, start_address = ?, start_lat = ?, start_lng = ?,
            end_location_name = ?, end_address = ?, end_lat = ?, end_lng = ?,
            total_distance_km = ?, estimated_travel_time_min = ?,
            overview_polyline = ?, waypoints_json = ?, toll_gates_json = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          cleanCorridorName,
          sLoc, start_address || '', start_lat, start_lng,
          eLoc, end_address || '', end_lat, end_lng,
          total_distance_km || 0, 120,
          polylineStr, '[]', tollGatesJson,
          existingCorridor.id
        );
        savedCorridorRow = db.prepare('SELECT * FROM saved_corridors WHERE id = ?').get(existingCorridor.id);
      } else {
        const cInfo = db.prepare(`
          INSERT INTO saved_corridors (
            route_name, start_location_name, start_address, start_lat, start_lng,
            end_location_name, end_address, end_lat, end_lng,
            total_distance_km, estimated_travel_time_min,
            overview_polyline, waypoints_json, toll_gates_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          cleanCorridorName,
          sLoc, start_address || '', start_lat, start_lng,
          eLoc, end_address || '', end_lat, end_lng,
          total_distance_km || 0, 120,
          polylineStr, '[]', tollGatesJson
        );
        savedCorridorRow = db.prepare('SELECT * FROM saved_corridors WHERE id = ?').get(cInfo.lastInsertRowid);
      }
      if (savedCorridorRow) {
        unhideSavedCorridorName(cleanCorridorName);
        supabaseService.unhideCorridor(cleanCorridorName);
        supabaseService.syncCorridor(savedCorridorRow);
      }
    } catch (_) { }
  });

  try {
    batchTx();

    if (typeof db.backupRoutesToFile === 'function') {
      db.backupRoutesToFile();
    }

    // Async sync created routes and vehicles to Supabase safely without wiping cloud routes
    (async () => {
      try {
        for (const [vId, vTrips] of vehicleTripsMap.entries()) {
          const updatedVehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vId);
          if (updatedVehicle) {
            await supabaseService.syncVehicle(updatedVehicle, db);
            try {
              await supabaseService.query(
                'UPDATE routes SET is_active = 0 WHERE vehicle_id = $1 OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM($2)))',
                [vId, updatedVehicle.registration_no]
              );
            } catch (e) {
              console.error('[Supabase Route Active Update Error]:', e.message);
            }
          }
        }

        const batchFastagTxs = [];
        for (const cr of createdRoutes) {
          const fullRoute = db.prepare('SELECT * FROM routes WHERE id = ?').get(cr.id);
          if (fullRoute) await supabaseService.syncRoute(fullRoute);
          const rTxs = db.prepare('SELECT * FROM fastag_transactions WHERE route_id = ?').all(cr.id);
          batchFastagTxs.push(...rTxs);
        }
        if (batchFastagTxs.length > 0 && typeof supabaseService.syncFastagTransactionsBatch === 'function') {
          await supabaseService.syncFastagTransactionsBatch(batchFastagTxs);
        }
      } catch (err) {
        console.error('[Batch Import Supabase Sync Error]:', err.message);
      }
    })();

    const vehiclesList = Array.from(vehicleMap.keys());
    res.json({
      success: true,
      totalRows: trips.length,
      createdCount: createdRoutes.length,
      restrictedCount: 0,
      vehiclesCount: vehiclesList.length,
      vehicles: vehiclesList,
      createdTrips: createdRoutes,
      restrictedTrips: [],
      message: `${createdRoutes.length} Trips successfully created across ${vehiclesList.length} vehicle(s) (${vehiclesList.join(', ')})!`
    });
  } catch (err) {
    console.error('Batch Import Trips Error:', err);
    res.status(500).json({ error: 'Failed to batch import trips: ' + err.message });
  }
});

// Save or Update Vehicle Route (Admin Only)
app.post('/api/routes', authenticateToken, requireAdmin, async (req, res) => {
  const {
    vehicle_id,
    assigned_user_id,
    route_name,
    start_location_name,
    start_address,
    start_lat,
    start_lng,
    end_location_name,
    end_address,
    end_lat,
    end_lng,
    total_distance_km,
    estimated_travel_time_min,
    overview_polyline,
    route_color,
    waypoints,
    toll_gates,
    alternative_routes,
    trip_date,
    end_trip_date,
    start_trip_time,
    end_trip_time,
    total_toll_fee,
    stoppages_count,
    toll_gates_count,
    is_manual_route,
    axle_type
  } = req.body;

  if (!vehicle_id || !start_location_name || !end_location_name) {
    return res.status(400).json({ error: 'Vehicle ID, Starting location, and Ending destination are required.' });
  }

  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicle_id);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });

  const vehicleRegNo = (vehicle.registration_no || `TRUCK-${vehicle_id}`).trim().toUpperCase();

  const waypointsJson = JSON.stringify(waypoints || []);
  const tollGatesJson = JSON.stringify(toll_gates || []);
  const altRoutesJson = JSON.stringify(alternative_routes || []);
  const polylineStr = typeof overview_polyline === 'string' ? overview_polyline : JSON.stringify(overview_polyline || []);

  const normalizedTripDate = normalizeRouteDateToYMD(trip_date);
  const normalizedEndTripDate = end_trip_date ? normalizeRouteDateToYMD(end_trip_date) : normalizedTripDate;

  const effectiveTollFee = Number(total_toll_fee) > 0
    ? Number(total_toll_fee)
    : (Array.isArray(toll_gates) ? toll_gates.reduce((sum, t) => sum + (Number(t.charges) || 0), 0) : 0);

  const saveTx = db.transaction(() => {
    // If admin explicitly allots this vehicle to a specific driver/user, verify user exists before updating FK
    if (assigned_user_id) {
      const validAssignedUser = db.prepare('SELECT id FROM users WHERE id = ?').get(parseInt(assigned_user_id));
      if (validAssignedUser) {
        db.prepare('UPDATE vehicles SET assigned_user_id = ? WHERE id = ?').run(validAssignedUser.id, vehicle_id);
      }
    }

    // Deactivate previous active routes for this vehicle (by vehicle_id or registration number)
    db.prepare(`
      UPDATE routes SET is_active = 0 
      WHERE vehicle_id = ? 
         OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM(?)))
    `).run(vehicle_id, vehicleRegNo);

    const insertRouteStmt = db.prepare(`
      INSERT INTO routes (
        vehicle_id, route_name, start_location_name, start_address, start_lat, start_lng,
        end_location_name, end_address, end_lat, end_lng, total_distance_km, estimated_travel_time_min,
        overview_polyline, route_color, waypoints_json, toll_gates_json, alternative_routes_json,
        trip_date, end_trip_date, start_trip_time, end_trip_time, total_toll_fee, stoppages_count, toll_gates_count, is_active,
        vehicle_registration_no
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `);

    const result = insertRouteStmt.run(
      vehicle_id,
      route_name || `${start_location_name} to ${end_location_name}`,
      start_location_name,
      start_address || '',
      start_lat,
      start_lng,
      end_location_name,
      end_address || '',
      end_lat,
      end_lng,
      total_distance_km,
      estimated_travel_time_min,
      polylineStr,
      route_color || '#EF4444',
      waypointsJson,
      tollGatesJson,
      altRoutesJson,
      normalizedTripDate,
      normalizedEndTripDate,
      start_trip_time || '08:00 AM',
      end_trip_time || '06:00 PM',
      effectiveTollFee,
      Number(stoppages_count) || (waypoints ? waypoints.length : 0),
      Number(toll_gates_count) || (toll_gates ? toll_gates.length : 0),
      vehicleRegNo
    );

    // Also mirror into saved_corridors permanently (Immortal across Vehicle / User deletion)
    try {
      const cleanCorridorName = (route_name || `${start_location_name} to ${end_location_name}`)
        .replace(/^[A-Z0-9]{8,12}:\s*/i, '')
        .replace(/\r?\n/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const sLoc = (start_location_name || '').replace(/\r?\n/g, ' ').trim();
      const eLoc = (end_location_name || '').replace(/\r?\n/g, ' ').trim();

      const existingCorridor = db.prepare(`
        SELECT id FROM saved_corridors 
        WHERE LOWER(TRIM(route_name)) = LOWER(TRIM(?))
      `).get(cleanCorridorName);

      let savedCorridorRow;
      if (existingCorridor) {
        db.prepare(`
          UPDATE saved_corridors SET
            route_name = ?,
            start_location_name = ?, start_address = ?, start_lat = ?, start_lng = ?,
            end_location_name = ?, end_address = ?, end_lat = ?, end_lng = ?,
            total_distance_km = ?, estimated_travel_time_min = ?,
            overview_polyline = ?, waypoints_json = ?, toll_gates_json = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          cleanCorridorName,
          sLoc, start_address || '', start_lat, start_lng,
          eLoc, end_address || '', end_lat, end_lng,
          total_distance_km || 0, estimated_travel_time_min || 0,
          polylineStr, waypointsJson, tollGatesJson,
          existingCorridor.id
        );
        savedCorridorRow = db.prepare('SELECT * FROM saved_corridors WHERE id = ?').get(existingCorridor.id);
      } else {
        const cInfo = db.prepare(`
          INSERT INTO saved_corridors (
            route_name, start_location_name, start_address, start_lat, start_lng,
            end_location_name, end_address, end_lat, end_lng,
            total_distance_km, estimated_travel_time_min,
            overview_polyline, waypoints_json, toll_gates_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          cleanCorridorName,
          sLoc, start_address || '', start_lat, start_lng,
          eLoc, end_address || '', end_lat, end_lng,
          total_distance_km || 0, estimated_travel_time_min || 0,
          polylineStr, waypointsJson, tollGatesJson
        );
        savedCorridorRow = db.prepare('SELECT * FROM saved_corridors WHERE id = ?').get(cInfo.lastInsertRowid);
      }
      if (savedCorridorRow) {
        unhideSavedCorridorName(cleanCorridorName);
        supabaseService.unhideCorridor(cleanCorridorName);
        supabaseService.syncCorridor(savedCorridorRow);
      }
    } catch (_) { }

    const routeId = result.lastInsertRowid;

    // Insert Stoppages
    if (waypoints && Array.isArray(waypoints)) {
      const stopStmt = db.prepare(`
        INSERT INTO stoppages (route_id, sequence_order, name, address, lat, lng, stop_duration_mins)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      waypoints.forEach((w, idx) => {
        stopStmt.run(
          routeId,
          idx + 1,
          w.name || `Stoppage #${idx + 1}`,
          w.address || '',
          Number(w.lat) || 0,
          Number(w.lng) || 0,
          Number(w.duration ?? w.stop_duration_mins) || 15
        );
      });
    }

    // Insert Manual Tolls & Generate corresponding FASTag Toll Bills
    if (toll_gates && Array.isArray(toll_gates)) {
      const manualStmt = db.prepare(`
        INSERT INTO manual_toll_gates (route_id, name, lat, lng, charges, toll_type)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      toll_gates.forEach((t, idx) => {
        manualStmt.run(
          routeId,
          t.name || `Toll Plaza #${idx + 1}`,
          Number(t.lat) || 0,
          Number(t.lng) || 0,
          Number(t.charges) || 0,
          t.toll_type || 'FASTag ETC'
        );
      });

      generateFastagBillsForRoute({
        routeId,
        vehicle,
        toll_gates,
        trip_date: normalizedTripDate,
        end_trip_date: normalizedEndTripDate,
        start_trip_time,
        end_trip_time,
        estimated_travel_time_min,
        overview_polyline: polylineStr,
        start_lat,
        start_lng,
        end_lat,
        end_lng,
        total_distance_km,
        is_manual_route,
        axle_type
      });
    }

    // Update vehicle's coordinates, times, tolls, stoppages, and status
    db.prepare(`
      UPDATE vehicles SET 
        current_lat = ?, 
        current_lng = ?, 
        status = 'moving',
        current_speed = 62.0,
        start_trip_time = ?,
        end_trip_time = ?,
        total_toll_fee = ?,
        stoppages_count = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      start_lat,
      start_lng,
      start_trip_time || '08:00 AM',
      end_trip_time || '06:00 PM',
      effectiveTollFee,
      Number(stoppages_count) || (waypoints ? waypoints.length : 0),
      vehicle_id
    );

    return routeId;
  });

  try {
    const newRouteId = saveTx();
    if (typeof db.backupRoutesToFile === 'function') {
      db.backupRoutesToFile();
    }
    const targetVehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicle_id);
    if (targetVehicle) {
      // 1. Sync vehicle to cloud database FIRST so foreign keys exist
      try {
        await supabaseService.syncVehicle(targetVehicle, db);
      } catch (e) { }
    }

    const savedRoute = db.prepare('SELECT * FROM routes WHERE id = ?').get(newRouteId);
    if (savedRoute) {
      try {
        await supabaseService.query(
          'UPDATE routes SET is_active = 0 WHERE vehicle_id = $1 OR (vehicle_registration_no IS NOT NULL AND LOWER(TRIM(vehicle_registration_no)) = LOWER(TRIM($2)))',
          [vehicle_id, vehicleRegNo]
        );
      } catch (e) { }
      // 2. Sync route to cloud database
      await supabaseService.syncRoute(savedRoute);

      if (targetVehicle) {
        await supabaseService.syncVehicle(targetVehicle, db);

        const rawAssignedUserId = assigned_user_id ? parseInt(assigned_user_id) : targetVehicle.assigned_user_id;
        const validUserRow = rawAssignedUserId ? db.prepare('SELECT id, phone, email FROM users WHERE id = ?').get(rawAssignedUserId) : null;
        if (validUserRow) {
          const adminRow = req.user?.id
            ? (db.prepare('SELECT id FROM users WHERE id = ?').get(req.user.id) || db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get())
            : db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
          const allocatedById = adminRow ? adminRow.id : null;

          try {
            db.prepare(`
              INSERT INTO vehicle_allocations (vehicle_id, user_id, allocated_by, route_id, allocation_status, notes)
              VALUES (?, ?, ?, ?, 'ACTIVE', 'Admin allocated vehicle and route corridor')
            `).run(targetVehicle.id, validUserRow.id, allocatedById, newRouteId);
          } catch (allocErr) {
            console.warn('[Route Save] Allocation insert skipped:', allocErr.message);
          }

          await supabaseService.syncVehicleAllocation({
            vehicle_id: targetVehicle.id,
            user_id: validUserRow.id,
            registration_no: targetVehicle.registration_no,
            user_phone: validUserRow.phone,
            user_email: validUserRow.email,
            allocated_by: allocatedById,
            route_id: newRouteId,
            allocation_status: 'ACTIVE',
            notes: 'Admin allocated vehicle and route corridor'
          });
        }
      }

      // Sync generated FASTag transactions for this route to live Supabase Cloud
      const routeTxs = db.prepare('SELECT * FROM fastag_transactions WHERE route_id = ?').all(newRouteId);
      for (const tx of routeTxs) {
        try {
          await supabaseService.syncFastagTransaction(tx);
        } catch (e) {
          console.error('[Route FASTag Sync Error]:', e.message);
        }
      }
    }

    res.status(201).json({
      message: 'Route saved and assigned to vehicle successfully.',
      route: savedRoute
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save route: ' + err.message });
  }
});

// Edit Route / Trip Record (Admin Only)
app.put('/api/routes/:id', authenticateToken, requireAdmin, async (req, res) => {
  const routeId = req.params.id;
  const {
    route_name,
    start_location_name,
    start_address,
    end_location_name,
    end_address,
    trip_date,
    end_trip_date,
    start_trip_time,
    end_trip_time,
    total_distance_km,
    estimated_travel_time_min,
    stoppages_count,
    total_toll_fee,
    operational_status
  } = req.body;

  try {
    const route = db.prepare('SELECT * FROM routes WHERE id = ?').get(routeId);
    if (!route) {
      return res.status(404).json({ error: 'Route / trip not found' });
    }

    const updatedName = route_name !== undefined ? route_name.trim() : route.route_name;
    const updatedStart = start_location_name !== undefined ? start_location_name.replace(/\r?\n/g, ' ').trim() : route.start_location_name;
    const updatedStartAddr = start_address !== undefined ? start_address : route.start_address;
    const updatedEnd = end_location_name !== undefined ? end_location_name.replace(/\r?\n/g, ' ').trim() : route.end_location_name;
    const updatedEndAddr = end_address !== undefined ? end_address : route.end_address;
    const updatedDate = trip_date !== undefined ? trip_date : route.trip_date;
    const updatedEndDate = end_trip_date !== undefined ? end_trip_date : (trip_date !== undefined ? trip_date : route.end_trip_date);
    const updatedStartTime = start_trip_time !== undefined ? start_trip_time : route.start_trip_time;
    const updatedEndTime = end_trip_time !== undefined ? end_trip_time : route.end_trip_time;
    const updatedDist = total_distance_km !== undefined ? Number(total_distance_km) : route.total_distance_km;
    const updatedTravelTime = estimated_travel_time_min !== undefined ? Number(estimated_travel_time_min) : route.estimated_travel_time_min;
    const updatedStops = stoppages_count !== undefined ? Number(stoppages_count) : route.stoppages_count;
    const updatedTollFee = total_toll_fee !== undefined ? Number(total_toll_fee) : route.total_toll_fee;
    const updatedStatus = operational_status !== undefined ? operational_status : (route.operational_status || 'stop');

    db.prepare(`
      UPDATE routes SET
        route_name = ?,
        start_location_name = ?,
        start_address = ?,
        end_location_name = ?,
        end_address = ?,
        trip_date = ?,
        end_trip_date = ?,
        start_trip_time = ?,
        end_trip_time = ?,
        total_distance_km = ?,
        estimated_travel_time_min = ?,
        stoppages_count = ?,
        total_toll_fee = ?,
        operational_status = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      updatedName, updatedStart, updatedStartAddr,
      updatedEnd, updatedEndAddr,
      updatedDate, updatedEndDate, updatedStartTime, updatedEndTime,
      updatedDist, updatedTravelTime, updatedStops, updatedTollFee,
      updatedStatus, routeId
    );

    const updatedRoute = db.prepare('SELECT * FROM routes WHERE id = ?').get(routeId);

    // If this route is active, update vehicle status and route telemetry
    if (updatedRoute.vehicle_id && (updatedRoute.is_active === 1 || updatedRoute.is_active === true)) {
      db.prepare(`
        UPDATE vehicles SET
          status = ?,
          start_trip_time = ?,
          end_trip_time = ?,
          total_toll_fee = ?,
          stoppages_count = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(updatedStatus, updatedStartTime, updatedEndTime, updatedTollFee, updatedStops, updatedRoute.vehicle_id);
      const updatedVehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(updatedRoute.vehicle_id);
      if (updatedVehicle) supabaseService.syncVehicle(updatedVehicle);
    }

    // Mirror update into saved_corridors if exists
    try {
      const existingCorridor = db.prepare('SELECT id FROM saved_corridors WHERE LOWER(TRIM(route_name)) = LOWER(TRIM(?))').get(updatedName);
      if (existingCorridor) {
        db.prepare(`
          UPDATE saved_corridors SET
            start_location_name = ?, end_location_name = ?, total_distance_km = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(updatedStart, updatedEnd, updatedDist, existingCorridor.id);
      }
    } catch (_) { }

    await supabaseService.syncRoute(updatedRoute);
    if (typeof db.backupRoutesToFile === 'function') {
      db.backupRoutesToFile();
    }

    res.json({ success: true, message: 'Route updated successfully', route: updatedRoute });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update route: ' + err.message });
  }
});

// Delete Route (Admin Only) - Removes specific trip record while permanently keeping saved corridors immortal
app.delete('/api/routes/:id', authenticateToken, requireAdmin, async (req, res) => {
  const routeId = req.params.id;
  try {
    const route = db.prepare('SELECT * FROM routes WHERE id = ?').get(routeId);
    db.prepare('DELETE FROM fastag_transactions WHERE route_id = ?').run(routeId);
    db.prepare('DELETE FROM stoppages WHERE route_id = ?').run(routeId);
    db.prepare('DELETE FROM manual_toll_gates WHERE route_id = ?').run(routeId);
    db.prepare('DELETE FROM routes WHERE id = ?').run(routeId);
    await supabaseService.deleteRoute(routeId);

    if (route && route.vehicle_id && (route.is_active === 1 || route.is_active === true)) {
      const nextActive = db.prepare('SELECT id FROM routes WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1').get(route.vehicle_id);
      if (nextActive) {
        db.prepare('UPDATE routes SET is_active = 1 WHERE id = ?').run(nextActive.id);
      }
    }

    if (typeof db.backupRoutesToFile === 'function') {
      db.backupRoutesToFile();
    }

    res.json({ message: 'Route trip record deleted successfully from history' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete route: ' + err.message });
  }
});

function getHiddenSavedCorridorSet() {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'hidden_saved_corridor_names'").get();
    if (row?.value) {
      const arr = JSON.parse(row.value);
      if (Array.isArray(arr)) {
        return new Set(arr.map(x => String(x || '').trim().toLowerCase()).filter(Boolean));
      }
    }
  } catch (_) { }
  return new Set();
}

function saveHiddenSavedCorridorSet(hiddenSet) {
  try {
    const arr = Array.from(hiddenSet);
    db.prepare(`
      INSERT INTO settings (key, value) VALUES ('hidden_saved_corridor_names', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(arr));
  } catch (_) { }
}

function hideSavedCorridorName(name) {
  const cleanKey = String(name || '').replace(/^[A-Z0-9]{8,12}:\s*/i, '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!cleanKey) return;
  const set = getHiddenSavedCorridorSet();
  set.add(cleanKey);
  saveHiddenSavedCorridorSet(set);
}

function unhideSavedCorridorName(name) {
  const cleanKey = String(name || '').replace(/^[A-Z0-9]{8,12}:\s*/i, '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!cleanKey) return;
  const set = getHiddenSavedCorridorSet();
  if (set.delete(cleanKey)) {
    saveHiddenSavedCorridorSet(set);
  }
}

// Delete Saved Route / Corridor from Dropdown List (Admin Only)
app.delete('/api/routes/saved-corridors', authenticateToken, requireAdmin, async (req, res) => {
  const rawName = (req.query.route_name || req.body?.route_name || '').toString();
  const rawId = req.query.id || req.body?.id;

  let targetName = rawName.replace(/^[A-Z0-9]{8,12}:\s*/i, '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!targetName && rawId) {
    const cRow = db.prepare('SELECT route_name FROM saved_corridors WHERE id = ?').get(Number(rawId));
    if (cRow?.route_name) targetName = cRow.route_name.trim();
  }

  if (!targetName && !rawId) {
    return res.status(400).json({ error: 'Route name or id is required to delete saved route.' });
  }

  try {
    if (rawId) {
      db.prepare('DELETE FROM saved_corridors WHERE id = ?').run(Number(rawId));
    }
    if (targetName) {
      db.prepare('DELETE FROM saved_corridors WHERE LOWER(TRIM(route_name)) = LOWER(TRIM(?))').run(targetName);
      hideSavedCorridorName(targetName);
      try {
        await supabaseService.deleteCorridor(targetName);
      } catch (_) { }
    }

    res.json({ success: true, message: 'Saved route deleted successfully.', route_name: targetName });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete saved route: ' + err.message });
  }
});

// Get Previously Saved / Existing Corridors Across ALL Users and Vehicles (100% Immortal & Deduplicated - 1 Entry Per Route)
app.get('/api/routes/saved-corridors', authenticateToken, async (req, res) => {
  try {
    const hiddenNames = getHiddenSavedCorridorSet();
    if (supabaseService.isConnected && typeof supabaseService.getHiddenCorridorKeys === 'function') {
      try {
        const cloudHidden = await supabaseService.getHiddenCorridorKeys();
        if (cloudHidden.length > 0) {
          cloudHidden.forEach(k => hiddenNames.add(k));
          saveHiddenSavedCorridorSet(hiddenNames);
        }
      } catch (_) { }
    }
    let dedicatedCorridors = [];
    try {
      dedicatedCorridors = db.prepare(`
        SELECT 
          id, 
          route_name, 
          start_location_name, 
          start_address, 
          start_lat, 
          start_lng, 
          end_location_name, 
          end_address, 
          end_lat, 
          end_lng, 
          total_distance_km, 
          estimated_travel_time_min, 
          overview_polyline, 
          waypoints_json, 
          toll_gates_json, 
          alternative_routes_json,
          created_at
        FROM saved_corridors
        ORDER BY id DESC
      `).all();
    } catch (e) { }

    // If local SQLite has no corridors (e.g. freshly started container or new machine), pull from Supabase Cloud
    if (dedicatedCorridors.length === 0 && supabaseService.isConnected) {
      try {
        const sbRes = await supabaseService.query('SELECT * FROM saved_corridors ORDER BY id DESC');
        if (sbRes && sbRes.rows && sbRes.rows.length > 0) {
          dedicatedCorridors = sbRes.rows;
          // Also persist into local SQLite so it stays fast
          const insertStmt = db.prepare(`
            INSERT INTO saved_corridors (
              route_name, start_location_name, start_address, start_lat, start_lng,
              end_location_name, end_address, end_lat, end_lng,
              total_distance_km, estimated_travel_time_min,
              overview_polyline, waypoints_json, toll_gates_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          const existingNames = new Set(db.prepare('SELECT LOWER(TRIM(route_name)) as n FROM saved_corridors').all().map(r => r.n));
          for (const c of sbRes.rows) {
            const n = (c.route_name || '').toLowerCase().trim();
            if (n && !existingNames.has(n)) {
              existingNames.add(n);
              try {
                insertStmt.run(
                  c.route_name, c.start_location_name, c.start_address || '', c.start_lat, c.start_lng,
                  c.end_location_name, c.end_address || '', c.end_lat, c.end_lng,
                  c.total_distance_km || 0, c.estimated_travel_time_min || 0,
                  c.overview_polyline || '', c.waypoints_json || '[]', c.toll_gates_json || '[]'
                );
              } catch (_) { }
            }
          }
        }
      } catch (sbErr) {
        console.error('[saved-corridors Supabase Fallback Warning]:', sbErr.message);
      }
    }

    const routesCorridors = db.prepare(`
      SELECT 
        r.id, 
        r.vehicle_id,
        r.route_name, 
        r.start_location_name, 
        r.start_address, 
        r.start_lat, 
        r.start_lng, 
        r.end_location_name, 
        r.end_address, 
        r.end_lat, 
        r.end_lng, 
        r.total_distance_km, 
        r.estimated_travel_time_min, 
        r.overview_polyline, 
        r.waypoints_json, 
        r.toll_gates_json, 
        r.alternative_routes_json,
        r.trip_date, 
        r.start_trip_time, 
        r.end_trip_time,
        r.total_toll_fee,
        r.stoppages_count,
        r.toll_gates_count,
        r.created_at,
        COALESCE(v.registration_no, r.vehicle_registration_no, 'Saved Route') as vehicle_registration_no,
        COALESCE(v.name_model, 'Saved Vehicle') as vehicle_name_model,
        u.id as user_id,
        u.name as user_name,
        u.email as user_email
      FROM routes r
      LEFT JOIN vehicles v ON r.vehicle_id = v.id
      LEFT JOIN users u ON v.assigned_user_id = u.id
      ORDER BY r.id DESC
    `).all();

    const sanitizeTolls = (rawTg) => {
      let list = [];
      try {
        const parsed = typeof rawTg === 'string' ? JSON.parse(rawTg) : rawTg;
        if (Array.isArray(parsed)) {
          const seen = new Set();
          for (const t of parsed) {
            const k = `${t.name || ''}_${Number(t.lat || 0).toFixed(4)}_${Number(t.lng || 0).toFixed(4)}`;
            if (!seen.has(k)) {
              seen.add(k);
              list.push(t);
            }
          }
        }
      } catch (_) { }
      return list;
    };

    // Helper to get clean normalized route name
    const getCleanName = (rawName, startLoc, endLoc) => {
      let name = (rawName || '').replace(/^[A-Z0-9]{8,12}:\s*/i, '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
      if (!name && startLoc && endLoc) {
        name = `${startLoc} to ${endLoc}`.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
      }
      return name;
    };

    const combined = [];
    const seenNames = new Set();

    // 1. Process dedicated saved corridors first (Highest priority permanent corridors - preserve every unique route_name)
    for (const c of dedicatedCorridors) {
      const cleanName = getCleanName(c.route_name, c.start_location_name, c.end_location_name);
      const nameKey = cleanName.toLowerCase();

      if (nameKey && !hiddenNames.has(nameKey) && !seenNames.has(nameKey)) {
        seenNames.add(nameKey);

        let wp = [];
        try { if (c.waypoints_json) wp = typeof c.waypoints_json === 'string' ? JSON.parse(c.waypoints_json) : c.waypoints_json; } catch (_) { }
        const tg = sanitizeTolls(c.toll_gates_json);
        combined.push({
          ...c,
          route_name: cleanName,
          start_location_name: (c.start_location_name || '').replace(/\r?\n/g, ' ').trim(),
          end_location_name: (c.end_location_name || '').replace(/\r?\n/g, ' ').trim(),
          waypoints: wp,
          toll_gates: tg
        });
      }
    }

    // 2. Process routes from routes table (only add if route_name not already in saved corridors)
    for (const r of routesCorridors) {
      const cleanName = getCleanName(r.route_name, r.start_location_name, r.end_location_name);
      const nameKey = cleanName.toLowerCase();

      if (nameKey && !hiddenNames.has(nameKey) && !seenNames.has(nameKey)) {
        seenNames.add(nameKey);

        let wp = [];
        try { if (r.waypoints_json) wp = typeof r.waypoints_json === 'string' ? JSON.parse(r.waypoints_json) : r.waypoints_json; } catch (_) { }
        const tg = sanitizeTolls(r.toll_gates_json);
        combined.push({
          ...r,
          route_name: cleanName,
          start_location_name: (r.start_location_name || '').replace(/\r?\n/g, ' ').trim(),
          end_location_name: (r.end_location_name || '').replace(/\r?\n/g, ' ').trim(),
          waypoints: wp,
          toll_gates: tg
        });
      }
    }

    res.json(combined);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch saved corridors: ' + err.message });
  }
});

// Get all trips recorded across ALL users and ALL vehicles (For Admin)
app.get('/api/trips/all', authenticateToken, requireAdmin, (req, res) => {
  try {
    const trips = db.prepare(`
      SELECT 
        r.*,
        COALESCE(v.registration_no, r.vehicle_registration_no, 'Saved Route') as vehicle_registration_no,
        COALESCE(v.name_model, 'Saved Vehicle') as vehicle_name_model,
        u.id as user_id,
        u.name as user_name,
        u.email as user_email
      FROM routes r
      LEFT JOIN vehicles v ON r.vehicle_id = v.id
      LEFT JOIN users u ON v.assigned_user_id = u.id
      ORDER BY r.id DESC
    `).all();

    const formatted = trips.map(t => {
      let waypoints = [];
      try { if (t.waypoints_json) waypoints = typeof t.waypoints_json === 'string' ? JSON.parse(t.waypoints_json) : t.waypoints_json; } catch (_) { }
      let toll_gates = [];
      try { if (t.toll_gates_json) toll_gates = typeof t.toll_gates_json === 'string' ? JSON.parse(t.toll_gates_json) : t.toll_gates_json; } catch (_) { }
      return {
        ...t,
        waypoints: Array.isArray(waypoints) ? waypoints : [],
        toll_gates: Array.isArray(toll_gates) ? toll_gates : []
      };
    });

    res.json(formatted);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch all trips: ' + err.message });
  }
});

// ---------------- VEHICLE & ROUTE ALLOCATION FLOW ENDPOINTS ---------------- //

// Comprehensive Allocation Flow (Admin sees all, User sees their own)
app.get('/api/allocations', authenticateToken, (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const { status, search } = req.query;

  let conditions = [];
  let params = [];

  if (!isAdmin) {
    const userIds = getUserAssociatedUserIds(req.user.id);
    const uPlaceholders = userIds.map(() => '?').join(',');
    conditions.push(`va.user_id IN (${uPlaceholders})`);
    params.push(...userIds);
  }

  if (status && status !== 'all') {
    conditions.push('va.allocation_status = ?');
    params.push(status);
  }

  if (search && search.trim() !== '') {
    conditions.push('(v.registration_no LIKE ? OR u.name LIKE ? OR r.route_name LIKE ?)');
    const term = `%${search.trim()}%`;
    params.push(term, term, term);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const allocations = db.prepare(`
    SELECT 
      va.id as allocation_id,
      va.allocation_status,
      va.notes,
      va.allocated_at,
      va.updated_at,
      -- Vehicle Details
      v.id as vehicle_id,
      v.registration_no,
      v.name_model,
      v.vehicle_type,
      v.device_id,
      v.status as vehicle_status,
      v.current_speed,
      v.current_lat,
      v.current_lng,
      v.odometer_km,
      -- Driver / User Details
      u.id as driver_id,
      u.name as driver_name,
      u.email as driver_email,
      u.phone as driver_phone,
      u.role as driver_role,
      -- Route Details
      r.id as route_id,
      r.route_name,
      r.start_location_name,
      r.end_location_name,
      r.start_lat,
      r.start_lng,
      r.end_lat,
      r.end_lng,
      r.overview_polyline,
      r.toll_gates_json,
      r.total_distance_km,
      r.estimated_travel_time_min,
      r.trip_date,
      r.end_trip_date,
      r.start_trip_time,
      r.end_trip_time,
      r.is_active as route_is_active,
      -- FASTag Toll debits along this route
      (SELECT COUNT(*) FROM fastag_transactions ft WHERE ft.route_id = r.id) as fastag_plazas_count,
      (SELECT COALESCE(SUM(ft.amount), 0) FROM fastag_transactions ft WHERE ft.route_id = r.id) as total_toll_charges,
      -- Admin Allocator
      admin_u.name as allocated_by_name
    FROM vehicle_allocations va
    JOIN vehicles v ON va.vehicle_id = v.id
    JOIN users u ON va.user_id = u.id
    LEFT JOIN routes r ON va.route_id = r.id
    LEFT JOIN users admin_u ON va.allocated_by = admin_u.id
    ${whereClause}
    ORDER BY va.id DESC
  `).all(...params);

  res.json(allocations);
});

// Single Driver Active Allocation Endpoint (For Driver Mobile/Desktop Dashboard)
app.get('/api/allocations/my', authenticateToken, (req, res) => {
  const userIds = getUserAssociatedUserIds(req.user.id);
  const uPlaceholders = userIds.map(() => '?').join(',');

  const allocation = db.prepare(`
    SELECT 
      va.id as allocation_id,
      va.allocation_status,
      va.notes,
      va.allocated_at,
      v.id as vehicle_id,
      v.registration_no,
      v.name_model,
      v.vehicle_type,
      v.device_id,
      v.status as vehicle_status,
      v.current_speed,
      v.current_lat,
      v.current_lng,
      v.odometer_km,
      r.id as route_id,
      r.route_name,
      r.start_location_name,
      r.start_address,
      r.end_location_name,
      r.end_address,
      r.total_distance_km,
      r.estimated_travel_time_min,
      r.overview_polyline,
      r.waypoints_json,
      r.toll_gates_json,
      r.trip_date,
      r.end_trip_date,
      r.start_trip_time,
      r.end_trip_time
    FROM vehicle_allocations va
    JOIN vehicles v ON va.vehicle_id = v.id
    LEFT JOIN routes r ON (va.route_id = r.id OR (v.id = r.vehicle_id AND r.is_active = 1))
    WHERE va.user_id IN (${uPlaceholders}) AND va.allocation_status = 'ACTIVE'
    ORDER BY va.id DESC
    LIMIT 1
  `).get(...userIds);

  if (!allocation) {
    return res.json({ allocated: false, message: 'No vehicle or route currently assigned by fleet administrator.' });
  }

  // Fetch FASTag toll transactions for this vehicle/route
  const tolls = db.prepare(`
    SELECT * FROM fastag_transactions 
    WHERE vehicle_id = ? OR route_id = ?
    ORDER BY id ASC
  `).all(allocation.vehicle_id, allocation.route_id || 0);

  res.json({
    allocated: true,
    allocation: {
      ...allocation,
      waypoints: JSON.parse(allocation.waypoints_json || '[]'),
      toll_gates: JSON.parse(allocation.toll_gates_json || '[]'),
      tolls
    }
  });
});

// ---------------- FASTAG TOLL TRANSACTIONS & BILLING ROUTES ---------------- //

// 1. Get All FASTag Transactions & Invoices (with Filters & Summary Stats)
app.get('/api/fastag/transactions', authenticateToken, (req, res) => {
  const { vehicle_id, search, date, start_date, end_date } = req.query;
  const isAdmin = req.user.role === 'admin';

  let conditions = [];
  let params = [];

  // RBAC: Non-admin users see transactions for all vehicles assigned or allocated to them or their mobile number
  if (!isAdmin) {
    const accessibleVehicleIds = getAccessibleVehicleIdsForUser(req.user.id);
    if (accessibleVehicleIds.length === 0) {
      conditions.push('1 = 0');
    } else {
      const vPlaceholders = accessibleVehicleIds.map(() => '?').join(',');
      const accessibleVehRows = db.prepare(`SELECT DISTINCT registration_no FROM vehicles WHERE id IN (${vPlaceholders})`).all(...accessibleVehicleIds);
      const accessibleRegs = Array.from(new Set(accessibleVehRows.map(v => normalizeVehicleReg(v.registration_no)).filter(Boolean)));
      if (accessibleRegs.length > 0) {
        const regPlaceholders = accessibleRegs.map(() => '?').join(',');
        conditions.push(`(
          ft.vehicle_id IN (${vPlaceholders})
          OR (
            (ft.vehicle_id IS NULL OR ft.vehicle_id NOT IN (SELECT id FROM vehicles))
            AND UPPER(REPLACE(REPLACE(TRIM(COALESCE(ft.vehicle_registration_no, '')), '-', ''), ' ', '')) IN (${regPlaceholders})
          )
        )`);
        params.push(...accessibleVehicleIds, ...accessibleRegs);
      } else {
        conditions.push(`ft.vehicle_id IN (${vPlaceholders})`);
        params.push(...accessibleVehicleIds);
      }
    }
  }

  const hasVehicleFilter = Boolean(vehicle_id && vehicle_id !== 'all');
  if (hasVehicleFilter) {
    const selectedVeh = db.prepare('SELECT id, registration_no FROM vehicles WHERE id = ?').get(Number(vehicle_id));
    const cleanSelectedReg = selectedVeh ? normalizeVehicleReg(selectedVeh.registration_no) : '';
    if (cleanSelectedReg) {
      conditions.push(`(
        UPPER(REPLACE(REPLACE(TRIM(COALESCE(ft.vehicle_registration_no, '')), '-', ''), ' ', '')) = ?
        OR (TRIM(COALESCE(ft.vehicle_registration_no, '')) = '' AND ft.vehicle_id = ?)
      )`);
      params.push(cleanSelectedReg, Number(vehicle_id));
    } else {
      conditions.push('ft.vehicle_id = ?');
      params.push(Number(vehicle_id));
    }
  }

  if (search && search.trim() !== '') {
    const q = `%${search.trim()}%`;
    conditions.push(`(
      ft.toll_plaza_name LIKE ? OR 
      ft.highway_name LIKE ? OR 
      ft.transaction_id LIKE ? OR 
      ft.netc_reference_no LIKE ? OR 
      ft.vehicle_registration_no LIKE ?
    )`);
    params.push(q, q, q, q, q);
  }

  if (date && date.trim() !== '') {
    conditions.push("date(ft.crossing_time) = date(?)");
    params.push(date.trim());
  }

  if (start_date && start_date.trim() !== '') {
    conditions.push("date(ft.crossing_time) >= date(?)");
    params.push(start_date.trim());
  }

  if (end_date && end_date.trim() !== '') {
    conditions.push("date(ft.crossing_time) <= date(?)");
    params.push(end_date.trim());
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const hasAnyFilter = hasVehicleFilter || (search && search.trim() !== '') || (date && date.trim() !== '') || (start_date && start_date.trim() !== '') || (end_date && end_date.trim() !== '');
  const limitClause = hasAnyFilter ? '' : 'LIMIT 200';

  try {
    // Strictly join AT MOST ONE vehicle row per transaction so duplicate vehicle entries NEVER double/triple FASTag bills
    const sql = `
      SELECT 
        ft.*,
        COALESCE(NULLIF(TRIM(ft.vehicle_registration_no), ''), v.registration_no) as vehicle_registration_no,
        COALESCE(ft.vehicle_id, v.id) as vehicle_id,
        r.route_name,
        r.trip_date as route_trip_date,
        v.name_model as vehicle_model,
        v.vehicle_type,
        v.owner_name as truck_owner_name,
        u.name as driver_name,
        u.name as customer_name,
        u.phone as driver_phone,
        u.phone as customer_mobile
      FROM fastag_transactions ft
      LEFT JOIN vehicles v ON v.id = COALESCE(
        ft.vehicle_id,
        (SELECT id FROM vehicles WHERE UPPER(REPLACE(REPLACE(TRIM(COALESCE(registration_no, '')), '-', ''), ' ', '')) = UPPER(REPLACE(REPLACE(TRIM(COALESCE(ft.vehicle_registration_no, '')), '-', ''), ' ', '')) ORDER BY id DESC LIMIT 1)
      )
      LEFT JOIN routes r ON ft.route_id = r.id
      LEFT JOIN users u ON v.assigned_user_id = u.id
      ${whereClause}
      ORDER BY ft.crossing_time DESC, ft.id DESC
      ${limitClause}
    `;

    const rawTransactions = db.prepare(sql).all(...params);
    // Strict deduplication: remove duplicate TXN IDs, same-slot duplicates, and any fake route bills overlapping real bills
    const transactions = deduplicateFastagRows(rawTransactions);

    // Compute Summary Stats on deduplicated transactions
    const totalSpent = transactions.reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    const totalTolls = transactions.length;
    const uniqueVehicles = new Set(transactions.map(t => normalizeVehicleReg(t.vehicle_registration_no) || t.vehicle_id).filter(Boolean)).size;

    // Latest wallet balance from recent debit, or default commercial wallet
    const latestTx = transactions[0];
    const activeWalletBalance = latestTx?.wallet_balance_after ?? 18450.0;

    res.json({
      transactions,
      stats: {
        totalSpent,
        totalTolls,
        uniqueVehicles,
        activeWalletBalance
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve FASTag transactions: ' + err.message });
  }
});

// 2. Get Single FASTag Transaction / Tax Invoice Detail
app.get('/api/fastag/transactions/:id', authenticateToken, (req, res) => {
  try {
    const tx = db.prepare(`
      SELECT 
        ft.*,
        v.name_model as vehicle_model,
        v.chassis_number,
        v.imei_number,
        u.name as driver_name,
        u.phone as driver_phone
      FROM fastag_transactions ft
      LEFT JOIN vehicles v ON ft.vehicle_id = v.id
      LEFT JOIN users u ON v.assigned_user_id = u.id
      WHERE ft.id = ?
    `).get(req.params.id);

    if (!tx) {
      return res.status(404).json({ error: 'FASTag transaction not found.' });
    }

    if (req.user.role !== 'admin') {
      const accessibleVehicleIds = getAccessibleVehicleIdsForUser(req.user.id);
      if (!accessibleVehicleIds.includes(tx.vehicle_id)) {
        return res.status(403).json({ error: 'Access denied: You do not have permission to view this transaction.' });
      }
    }

    res.json(tx);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load transaction: ' + err.message });
  }
});

// 3. Create Manual FASTag Toll Bill / Transaction
app.post('/api/fastag/transactions', authenticateToken, async (req, res) => {
  const {
    vehicle_id,
    toll_plaza_name,
    highway_name,
    lat,
    lng,
    amount,
    crossing_time,
    lane_direction
  } = req.body;

  if (!vehicle_id || !toll_plaza_name || lat === undefined || lng === undefined) {
    return res.status(400).json({ error: 'Vehicle, Toll Plaza Name, and valid GPS coordinates (lat, lng) are required.' });
  }

  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicle_id);
  if (!vehicle) {
    return res.status(404).json({ error: 'Vehicle not found.' });
  }

  try {
    // Resolve official truck toll tariff & highway if not specified
    const tariff = fastagService.getTruckTollTariff(lat, lng, toll_plaza_name);
    const finalAmount = amount && Number(amount) > 0 ? Number(amount) : tariff.truckRate;
    const finalHighway = highway_name && highway_name.trim() !== '' ? highway_name : tariff.highway;
    const finalTime = crossing_time || new Date().toISOString().replace('T', ' ').substring(0, 19);

    // Prevent duplicate manual toll bill at identical vehicle + crossing minute + plaza + amount
    const cleanReg = normalizeVehicleReg(vehicle.registration_no);
    const candidateSig = buildFastagSignature({
      vehicle_registration_no: cleanReg,
      crossing_time: finalTime,
      amount: finalAmount,
      toll_plaza_name: tariff.officialName
    });
    const existingForVeh = db.prepare(`
      SELECT * FROM fastag_transactions
      WHERE UPPER(REPLACE(REPLACE(TRIM(COALESCE(vehicle_registration_no, '')), '-', ''), ' ', '')) = ?
    `).all(cleanReg);
    const dupMatch = existingForVeh.find(r => buildFastagSignature(r) === candidateSig);
    if (dupMatch) {
      return res.status(200).json({
        message: 'FASTag toll transaction already recorded for this timestamp.',
        transaction: dupMatch
      });
    }

    const txnId = fastagService.generateTransactionId(finalTime);
    const netcRef = fastagService.generateNetcReference(finalTime);
    const tagId = fastagService.generateTagId(vehicle.registration_no);

    // Get previous wallet balance
    const lastTx = db.prepare('SELECT wallet_balance_after FROM fastag_transactions WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1').get(vehicle_id);
    const balBefore = lastTx?.wallet_balance_after ?? 15000.0;
    const balAfter = Math.max(0, balBefore - finalAmount);

    const result = db.prepare(`
      INSERT INTO fastag_transactions (
        transaction_id, netc_reference_no, tag_id, vehicle_id, vehicle_registration_no,
        vehicle_class, route_id, toll_plaza_name, highway_name, lat, lng,
        amount, base_toll_fee, gst_amount, concessionaire_name, gstin,
        lane_direction, payment_status, crossing_time, wallet_balance_before, wallet_balance_after
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      txnId,
      netcRef,
      tagId,
      vehicle_id,
      vehicle.registration_no,
      'Commercial Truck (HCV / 3-Axle Truck)',
      null,
      tariff.officialName,
      finalHighway,
      Number(lat),
      Number(lng),
      finalAmount,
      finalAmount,
      0, // Exempt GST on National Highways
      tariff.concessionaire,
      tariff.gstin,
      lane_direction || 'Lane 04 - Dedicated FASTag ETC',
      'SUCCESS',
      finalTime,
      balBefore,
      balAfter
    );

    const newTx = db.prepare('SELECT * FROM fastag_transactions WHERE id = ?').get(result.lastInsertRowid);
    if (newTx) {
      try {
        await supabaseService.syncFastagTransaction(newTx);
      } catch (e) {
        console.error('[FASTag Sync to Supabase Error]:', e.message);
      }
    }
    res.status(201).json({
      message: 'FASTag toll transaction & tax invoice created successfully.',
      transaction: newTx
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create FASTag transaction: ' + err.message });
  }
});

// 4. Delete FASTag Transaction (Admin Only)
app.delete('/api/fastag/transactions/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const tx = db.prepare('SELECT transaction_id FROM fastag_transactions WHERE id = ?').get(req.params.id);
    db.prepare('DELETE FROM fastag_transactions WHERE id = ?').run(req.params.id);
    if (tx?.transaction_id) {
      await supabaseService.query('DELETE FROM fastag_transactions WHERE transaction_id = $1', [tx.transaction_id]);
    }
    res.json({ message: 'FASTag transaction deleted successfully.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete transaction: ' + err.message });
  }
});

// 5. Estimate Truck Toll Tariff for Given Coordinates
app.post('/api/fastag/estimate', authenticateToken, (req, res) => {
  const { lat, lng, plaza_name } = req.body;
  try {
    const tariff = fastagService.getTruckTollTariff(lat, lng, plaza_name);
    res.json(tariff);
  } catch (err) {
    res.status(500).json({ error: 'Failed to estimate toll tariff: ' + err.message });
  }
});

// ---------------- SETTINGS ROUTES ---------------- //

app.get('/api/settings', authenticateToken, (req, res) => {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const settingsObj = {};
  rows.forEach(r => {
    // Mask API key for non-admins
    if (r.key === 'google_maps_api_key' && req.user.role !== 'admin') {
      settingsObj[r.key] = r.value ? '••••••••••••••••' : '';
    } else {
      settingsObj[r.key] = r.value;
    }
  });
  res.json(settingsObj);
});

app.post('/api/settings', authenticateToken, requireAdmin, (req, res) => {
  const { google_maps_api_key, fleet_company_name, speed_alert_threshold } = req.body;
  const updateStmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');

  if (google_maps_api_key !== undefined) {
    updateStmt.run('google_maps_api_key', google_maps_api_key.trim());
  }
  if (fleet_company_name !== undefined) {
    updateStmt.run('fleet_company_name', fleet_company_name.trim());
  }
  if (speed_alert_threshold !== undefined) {
    updateStmt.run('speed_alert_threshold', speed_alert_threshold.toString());
  }

  res.json({ message: 'Settings updated successfully' });
});

// ---------------- GLOBAL SEARCH ENDPOINT ---------------- //
// Searches across all system entities: Vehicles, Routes, Users, and Pages
app.get('/api/search', authenticateToken, (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) {
    return res.json({ vehicles: [], routes: [], users: [], pages: [], total: 0 });
  }

  const queryPattern = `%${q}%`;

  try {
    // 1. Vehicles
    const vehicles = db.prepare(`
      SELECT v.id, v.registration_no, v.name_model, v.vehicle_type, v.status, v.current_speed, u.name as driver_name
      FROM vehicles v
      LEFT JOIN users u ON v.assigned_user_id = u.id
      WHERE v.registration_no LIKE ? OR v.name_model LIKE ? OR v.vehicle_type LIKE ? OR v.status LIKE ? OR u.name LIKE ?
      LIMIT 8
    `).all(queryPattern, queryPattern, queryPattern, queryPattern, queryPattern);

    // 2. Routes
    const routes = db.prepare(`
      SELECT r.id, r.vehicle_id, r.route_name, r.start_location_name, r.end_location_name, r.total_distance_km, r.estimated_travel_time_min, v.registration_no
      FROM routes r
      LEFT JOIN vehicles v ON r.vehicle_id = v.id
      WHERE r.route_name LIKE ? OR r.start_location_name LIKE ? OR r.end_location_name LIKE ? OR r.start_address LIKE ? OR r.end_address LIKE ?
      LIMIT 8
    `).all(queryPattern, queryPattern, queryPattern, queryPattern, queryPattern);

    const isAdmin = req.user?.role === 'admin';
    const currentDbUser = !isAdmin && req.user?.id
      ? db.prepare('SELECT role, COALESCE(show_fastag_tab, 1) as show_fastag_tab FROM users WHERE id = ?').get(req.user.id)
      : null;
    const canSeeFastag = isAdmin || isFastagTabEnabledForUser(currentDbUser);

    // 3. Users (Admin Only)
    const users = isAdmin ? db.prepare(`
      SELECT id, name, email, phone, role, status, avatar_color
      FROM users
      WHERE name LIKE ? OR email LIKE ? OR phone LIKE ? OR role LIKE ?
      LIMIT 8
    `).all(queryPattern, queryPattern, queryPattern, queryPattern) : [];

    // 4. FASTag Toll Invoices & Debits
    const fastag = canSeeFastag ? db.prepare(`
      SELECT id, transaction_id, netc_reference_no, toll_plaza_name, highway_name, amount, vehicle_registration_no, crossing_time
      FROM fastag_transactions
      WHERE toll_plaza_name LIKE ? OR highway_name LIKE ? OR transaction_id LIKE ? OR netc_reference_no LIKE ? OR vehicle_registration_no LIKE ?
      LIMIT 8
    `).all(queryPattern, queryPattern, queryPattern, queryPattern, queryPattern) : [];

    // 5. System Pages (Role-bounded to prevent any admin route planner leaks)
    const adminPages = [
      { title: 'Live User View', tab: 'vehicle-tracking', desc: 'Live user tracking and vehicle monitoring' },
      { title: 'Users', tab: 'users', desc: 'User accounts and assignments' },
      { title: 'Vehicles', tab: 'vehicles', desc: 'All registered fleet vehicles and GPS tracking' },
      { title: 'Route Planner', tab: 'routes', desc: 'Plan routes on Google Maps with tolls & stops' },
      { title: 'FASTag Tolls', tab: 'fastag', desc: 'Electronic toll collection bills, truck tariffs & tax invoices' },
      { title: 'Fleet Settings', tab: 'settings', desc: 'System configuration, Google Maps API key & preferences' }
    ];

    const userPages = [
      { title: 'Dashboard', tab: 'dashboard', desc: 'Fleet overview and assigned vehicle status' },
      { title: 'Live Tracking', tab: 'vehicle-tracking', desc: 'Real-time vehicle map tracking and telematics' },
      { title: 'Trip History', tab: 'history', desc: 'Date-wise vehicle journey logs and trips' },
      ...(canSeeFastag ? [{ title: 'FASTag Tolls', tab: 'fastag', desc: 'Electronic toll collection bills & invoices' }] : [])
    ];

    const systemPages = isAdmin ? adminPages : userPages;

    const qLower = q.toLowerCase();
    const pages = systemPages.filter(p =>
      p.title.toLowerCase().includes(qLower) || p.desc.toLowerCase().includes(qLower)
    );

    const total = vehicles.length + routes.length + users.length + fastag.length + pages.length;

    res.json({
      query: q,
      vehicles,
      routes,
      users,
      fastag,
      pages,
      total
    });
  } catch (err) {
    console.error('[Search API Error]', err);
    res.status(500).json({ error: 'Search failed: ' + err.message });
  }
});

// ---------------- LIVE SIMULATION TICK ---------------- //
// Moves moving vehicles slightly along their route so live map tracking feels genuinely alive!
setInterval(() => {
  try {
    const movingVehicles = db.prepare(`
      SELECT v.id, v.current_lat, v.current_lng, v.current_speed, r.overview_polyline
      FROM vehicles v
      JOIN routes r ON v.id = r.vehicle_id AND r.is_active = 1
      WHERE v.status = 'moving'
    `).all();

    for (const veh of movingVehicles) {
      if (!veh.overview_polyline) continue;
      try {
        let coords = JSON.parse(veh.overview_polyline);
        if (Array.isArray(coords) && coords.length > 1) {
          // Find closest coordinate index
          let closestIdx = 0;
          let minDist = Infinity;
          for (let i = 0; i < coords.length; i++) {
            const d = (coords[i][0] - veh.current_lat) ** 2 + (coords[i][1] - veh.current_lng) ** 2;
            if (d < minDist) {
              minDist = d;
              closestIdx = i;
            }
          }
          // Progress to next point
          const nextIdx = (closestIdx + 1) % coords.length;
          const nextPoint = coords[nextIdx];
          const newSpeed = Math.floor(48 + Math.random() * 26); // 48 - 74 km/h

          db.prepare(`
            UPDATE vehicles SET
              current_lat = ?,
              current_lng = ?,
              current_speed = ?,
              updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(nextPoint[0], nextPoint[1], newSpeed, veh.id);
        }
      } catch (e) {
        // polyline parse error
      }
    }
  } catch (err) {
    // background loop error
  }
}, 15000); // update every 15 seconds

// PostHog unhandled Express error handler (must be before catch-all / fallback)
posthogLogger.attachPostHogErrorHandler(app);

// SPA Catch-all: send index.html if frontend dist exists
app.use((req, res, next) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'API route not found' });
  }
  const indexPath = path.join(__dirname, '../frontend/dist/index.html');
  if (fs.existsSync(indexPath)) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return res.sendFile(indexPath);
  }
  res.status(200).json({ status: 'ok', service: 'GpsTrackX Backend API' });
});

// Repair any previously stored FASTag rows whose crossing_time/transaction_id contains NaN
// OR where a route generated multiple toll rows sharing the exact same minute.
async function repairCorruptNaNFastagRows() {
  try {
    const broken = db.prepare(`
      SELECT * FROM fastag_transactions
      WHERE crossing_time LIKE '%NaN%' OR transaction_id LIKE '%NaN%' OR netc_reference_no LIKE '%NaN%'
    `).all();

    const updateStmt = db.prepare(`
      UPDATE fastag_transactions
      SET crossing_time = ?, transaction_id = ?, netc_reference_no = ?
      WHERE id = ?
    `);

    if (broken && broken.length > 0) {
      for (let idx = 0; idx < broken.length; idx++) {
        const row = broken[idx];
        let linkedRoute = row.route_id ? db.prepare('SELECT * FROM routes WHERE id = ?').get(row.route_id) : null;
        if (!linkedRoute && row.vehicle_id) {
          linkedRoute = db.prepare('SELECT * FROM routes WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1').get(row.vehicle_id);
        }
        const tripDate = linkedRoute?.trip_date || (row.created_at ? String(row.created_at).slice(0, 10) : null);
        const endTripDate = linkedRoute?.end_trip_date || tripDate;
        const startTime = linkedRoute?.start_trip_time || '08:00 AM';
        const endTime = linkedRoute?.end_trip_time || '06:00 PM';
        const estMins = Math.max(30, Number(linkedRoute?.estimated_travel_time_min) || 180);
        const offsetMins = Math.round(((idx + 1) / (broken.length + 1)) * estMins);

        const cleanTime = (!row.crossing_time || String(row.crossing_time).includes('NaN'))
          ? fastagService.formatCrossingTimestamp(tripDate, startTime, offsetMins, endTripDate, endTime)
          : row.crossing_time;
        const cleanTxnId = (!row.transaction_id || String(row.transaction_id).includes('NaN'))
          ? fastagService.generateTransactionId(cleanTime)
          : row.transaction_id;
        const cleanNetc = (!row.netc_reference_no || String(row.netc_reference_no).includes('NaN'))
          ? fastagService.generateNetcReference(cleanTime)
          : row.netc_reference_no;

        updateStmt.run(cleanTime, cleanTxnId, cleanNetc, row.id);

        try {
          if (supabaseService.isConnected) {
            await supabaseService.query(
              `UPDATE fastag_transactions SET crossing_time = $1, transaction_id = $2, netc_reference_no = $3 WHERE transaction_id = $4`,
              [cleanTime, cleanTxnId, cleanNetc, row.transaction_id]
            );
          }
        } catch (_) { }
      }
      console.log(`[FASTag Repair] Repaired ${broken.length} NaN timestamp/txn rows cleanly.`);
    }

    // Also repair any route where 2+ toll bills share the exact same crossing minute (e.g. clamped 11:46 PM collisions)
    const collidingRouteRows = db.prepare(`
      SELECT route_id
      FROM fastag_transactions
      WHERE route_id IS NOT NULL
      GROUP BY route_id
      HAVING COUNT(*) >= 2 AND COUNT(*) > COUNT(DISTINCT substr(crossing_time, 1, 16))
    `).all();

    if (collidingRouteRows && collidingRouteRows.length > 0) {
      let repairedRoutesCount = 0;
      const updateTimeStmt = db.prepare('UPDATE fastag_transactions SET crossing_time = ? WHERE id = ?');

      for (const grp of collidingRouteRows) {
        const linkedRoute = db.prepare('SELECT * FROM routes WHERE id = ?').get(grp.route_id);
        const routeTxs = db.prepare('SELECT * FROM fastag_transactions WHERE route_id = ? ORDER BY id ASC').all(grp.route_id);
        if (!routeTxs || routeTxs.length < 2) continue;

        const fallbackDate = linkedRoute?.trip_date || String(routeTxs[0].crossing_time || routeTxs[0].created_at || '').slice(0, 10);
        const scheduled = fastagService.computeDistanceBasedTollTimestamps({
          tolls: routeTxs,
          overview_polyline: linkedRoute?.overview_polyline,
          start_lat: linkedRoute?.start_lat,
          start_lng: linkedRoute?.start_lng,
          end_lat: linkedRoute?.end_lat,
          end_lng: linkedRoute?.end_lng,
          total_distance_km: linkedRoute?.total_distance_km,
          trip_date: fallbackDate,
          end_trip_date: linkedRoute?.end_trip_date || fallbackDate,
          start_trip_time: linkedRoute?.start_trip_time || '08:00 AM',
          end_trip_time: linkedRoute?.end_trip_time || null,
          estimated_travel_time_min: linkedRoute?.estimated_travel_time_min
        });

        for (const item of scheduled) {
          const txRow = item.toll;
          updateTimeStmt.run(item.crossingTime, txRow.id);
          try {
            if (supabaseService.isConnected && txRow.transaction_id) {
              await supabaseService.query(
                `UPDATE fastag_transactions SET crossing_time = $1 WHERE transaction_id = $2`,
                [item.crossingTime, txRow.transaction_id]
              );
            }
          } catch (_) { }
        }
        repairedRoutesCount++;
      }
      if (repairedRoutesCount > 0) {
        console.log(`[FASTag Repair] Re-spaced same-minute toll collisions across ${repairedRoutesCount} route(s) using route distances.`);
      }
    }
  } catch (err) {
    console.warn('[FASTag Repair Warning]:', err.message);
  }
}

// Start Server - bind to 0.0.0.0 for Cloud containers (Render / Railway)
const server = app.listen(PORT, '0.0.0.0', async () => {
  console.log(`[GpsTrackX Server] Running on http://0.0.0.0:${PORT}`);
  posthogLogger.emitLog('info', `GpsTrackX Backend started on port ${PORT}`, { port: PORT });
  await repairCorruptNaNFastagRows();
  // Hydrate persistent cloud data from Supabase into SQLite on boot
  try {
    await supabaseService.syncFromSupabaseToSqlite(db);
    await repairCorruptNaNFastagRows();
  } catch (err) {
    console.error('[Startup Hydration Warning]:', err.message);
  }
});

const handleShutdown = async (signal) => {
  posthogLogger.emitLog('info', `GpsTrackX Backend shutting down (${signal})`, { signal });
  await posthogLogger.shutdownPostHog();
  server.close(() => process.exit(0));
};
process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
