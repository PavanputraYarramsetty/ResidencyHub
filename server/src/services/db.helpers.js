const { supabase, isConfigured } = require('../config/supabase');
const { logger } = require('../utils/logger');
const { AppError, BadRequestError, ConflictError, NotFoundError } = require('../utils/errors');

const DEFAULT_RESIDENCY_ID = '00000000-0000-0000-0000-000000000001';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_PAYMENT_MODES = new Set(['cash', 'upi', 'card', 'net_banking', 'split']);

const SEED_CATEGORIES = [
  {
    id: '00000000-0000-0000-0000-000000000101',
    name: 'AC Single',
    description: 'Cozy air-conditioned room for single occupancy',
    max_persons: 1,
    price_per_24_hours: 1500.0,
    amenities: ['AC', 'TV', 'Attached Bathroom', 'WiFi'],
  },
  {
    id: '00000000-0000-0000-0000-000000000102',
    name: 'AC Double',
    description: 'Comfortable air-conditioned room for two guests',
    max_persons: 2,
    price_per_24_hours: 2000.0,
    amenities: ['AC', 'TV', 'Attached Bathroom', 'WiFi', 'Geyser'],
  },
  {
    id: '00000000-0000-0000-0000-000000000103',
    name: 'AC Triple',
    description: 'Spacious air-conditioned room with three beds',
    max_persons: 3,
    price_per_24_hours: 2500.0,
    amenities: ['AC', 'TV', 'Attached Bathroom', 'WiFi', 'Geyser'],
  },
  {
    id: '00000000-0000-0000-0000-000000000104',
    name: 'Non-AC Single',
    description: 'Budget ventilated single room',
    max_persons: 1,
    price_per_24_hours: 800.0,
    amenities: ['Fan', 'TV', 'Attached Bathroom'],
  },
  {
    id: '00000000-0000-0000-0000-000000000105',
    name: 'Non-AC Double',
    description: 'Standard ventilated room for couples/two guests',
    max_persons: 2,
    price_per_24_hours: 1200.0,
    amenities: ['Fan', 'TV', 'Attached Bathroom'],
  },
  {
    id: '00000000-0000-0000-0000-000000000106',
    name: 'Non-AC Triple',
    description: 'Standard three-bed room for families',
    max_persons: 3,
    price_per_24_hours: 1600.0,
    amenities: ['Fan', 'TV', 'Attached Bathroom'],
  },
  {
    id: '00000000-0000-0000-0000-000000000107',
    name: 'Deluxe Suite',
    description: 'Premium luxury suite with living area and city view',
    max_persons: 4,
    price_per_24_hours: 3500.0,
    amenities: ['AC', 'Smart TV', 'Bathtub', 'High-speed WiFi', 'Mini Fridge', 'Room Service'],
  },
];

const SEED_FLOORS = [
  { id: '00000000-0000-0000-0000-000000000010', floor_number: 0, floor_name: 'Ground Floor' },
  { id: '00000000-0000-0000-0000-000000000020', floor_number: 1, floor_name: 'Floor 1' },
  { id: '00000000-0000-0000-0000-000000000030', floor_number: 2, floor_name: 'Floor 2' },
];

const SEED_ROOMS = [
  { id: '00000000-0000-0000-0000-000000000201', floor_id: '00000000-0000-0000-0000-000000000010', room_number: '101', category_id: '00000000-0000-0000-0000-000000000101', status: 'available' },
  { id: '00000000-0000-0000-0000-000000000202', floor_id: '00000000-0000-0000-0000-000000000010', room_number: '102', category_id: '00000000-0000-0000-0000-000000000102', status: 'available' },
  { id: '00000000-0000-0000-0000-000000000203', floor_id: '00000000-0000-0000-0000-000000000010', room_number: '103', category_id: '00000000-0000-0000-0000-000000000104', status: 'available' },
  { id: '00000000-0000-0000-0000-000000000204', floor_id: '00000000-0000-0000-0000-000000000010', room_number: '104', category_id: '00000000-0000-0000-0000-000000000105', status: 'available' },
  { id: '00000000-0000-0000-0000-000000000205', floor_id: '00000000-0000-0000-0000-000000000020', room_number: '201', category_id: '00000000-0000-0000-0000-000000000101', status: 'available' },
  { id: '00000000-0000-0000-0000-000000000206', floor_id: '00000000-0000-0000-0000-000000000020', room_number: '202', category_id: '00000000-0000-0000-0000-000000000102', status: 'available' },
  { id: '00000000-0000-0000-0000-000000000207', floor_id: '00000000-0000-0000-0000-000000000020', room_number: '203', category_id: '00000000-0000-0000-0000-000000000104', status: 'available' },
  { id: '00000000-0000-0000-0000-000000000208', floor_id: '00000000-0000-0000-0000-000000000020', room_number: '204', category_id: '00000000-0000-0000-0000-000000000105', status: 'available' },
  { id: '00000000-0000-0000-0000-000000000209', floor_id: '00000000-0000-0000-0000-000000000030', room_number: '301', category_id: '00000000-0000-0000-0000-000000000103', status: 'available' },
  { id: '00000000-0000-0000-0000-000000000210', floor_id: '00000000-0000-0000-0000-000000000030', room_number: '302', category_id: '00000000-0000-0000-0000-000000000107', status: 'available' },
];

let inventorySeeded = false;
let seedPromise = null;

function assertSupabase() {
  if (!isConfigured || !supabase) {
    throw new AppError(
      'Supabase database is not configured. Ensure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set.',
      500
    );
  }
  return supabase;
}

function unwrap(response, context = 'Database operation') {
  if (response.error) {
    const err = response.error;
    logger.error(`${context} failed:`, err);
    if (err.code === 'PGRST116') {
      throw new NotFoundError(`${context}: record not found`);
    }
    if (err.code === '23505') {
      throw new ConflictError(err.details || err.message || `${context}: duplicate record`);
    }
    if (err.code === '23503' || err.code === '22P02' || err.code === '23502') {
      throw new BadRequestError(err.message || `${context}: invalid input`);
    }
    throw new AppError(err.message || `${context} failed`, 500);
  }
  return response.data;
}

function normalizePaymentMode(mode) {
  const cleaned = String(mode || 'upi')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (cleaned === 'netbanking') return 'net_banking';
  return VALID_PAYMENT_MODES.has(cleaned) ? cleaned : 'upi';
}

function normalizeCategory(cat) {
  if (!cat) return null;
  const price = Number(cat.price_per_24_hours ?? cat.base_price ?? 1500);
  const maxPersons = Number(cat.max_persons ?? cat.max_occupancy ?? 2);
  return {
    ...cat,
    residency_id: DEFAULT_RESIDENCY_ID,
    price_per_24_hours: price,
    base_price: price,
    max_persons: maxPersons,
    max_occupancy: maxPersons,
    amenities: Array.isArray(cat.amenities) ? cat.amenities : ['TV', 'Attached Bathroom'],
    is_active: cat.is_active !== undefined ? Boolean(cat.is_active) : true,
  };
}

function normalizeFloor(floor) {
  if (!floor) return null;
  return {
    ...floor,
    residency_id: DEFAULT_RESIDENCY_ID,
  };
}

function normalizeCustomer(cust) {
  if (!cust) return null;
  return {
    ...cust,
    residency_id: DEFAULT_RESIDENCY_ID,
    aadhar_photo_url: cust.id_proof_url || null,
  };
}

function normalizeRoom(room) {
  if (!room) return null;
  const normalized = {
    ...room,
    residency_id: DEFAULT_RESIDENCY_ID,
  };
  if (room.room_categories) {
    normalized.room_categories = normalizeCategory(room.room_categories);
  }
  if (room.floors) {
    normalized.floors = normalizeFloor(room.floors);
  }
  return normalized;
}

function encodeBookingNotes(noOfPersons, notes) {
  const count = Number(noOfPersons);
  const cleanNotes = notes ? String(notes).trim() : '';
  if (!count && !cleanNotes) return null;
  return JSON.stringify({
    no_of_persons: count > 0 ? count : 1,
    ...(cleanNotes ? { text: cleanNotes } : {}),
  });
}

function parseBookingNotes(notes) {
  if (!notes) return { no_of_persons: 1, text: null };
  if (typeof notes === 'string' && notes.startsWith('{')) {
    try {
      const parsed = JSON.parse(notes);
      return {
        no_of_persons: Number(parsed.no_of_persons) || 1,
        text: parsed.text || null,
      };
    } catch {
      return { no_of_persons: 1, text: notes };
    }
  }
  return { no_of_persons: 1, text: notes };
}

function normalizeBooking(b) {
  if (!b) return null;
  const parsedNotes = parseBookingNotes(b.notes);
  const rate = Number(b.rate_per_24_hours ?? b.rate_per_day ?? 1500);
  const units = Number(b.billing_units ?? b.no_of_days ?? b.billable_days ?? 1);
  const cust = b.customers ? normalizeCustomer(b.customers) : null;
  const room = b.rooms ? normalizeRoom(b.rooms) : null;

  return {
    ...b,
    residency_id: DEFAULT_RESIDENCY_ID,
    rate_per_24_hours: rate,
    rate_per_day: rate,
    billing_units: units,
    no_of_days: units,
    billable_days: units,
    no_of_persons: b.no_of_persons || parsedNotes.no_of_persons || 1,
    number_of_persons: b.number_of_persons || parsedNotes.no_of_persons || 1,
    booking_date: b.check_in ? String(b.check_in).split('T')[0] : null,
    advance_amount: Number(b.advance_amount ?? 0),
    total_amount: Number(b.total_amount ?? 0),
    balance_amount: Number(b.balance_amount ?? 0),
    discount_percent: Number(b.discount_percent ?? 0),
    discount_amount: Number(b.discount_amount ?? 0),
    full_name: cust?.full_name || b.full_name || 'Guest',
    phone: cust?.phone || b.phone || '—',
    customers: cust,
    ...(room ? { rooms: room } : {}),
  };
}

/**
 * Seed default categories, floors, and rooms once if the database has no floors/rooms/bookings yet.
 */
async function ensureInitialInventory() {
  if (inventorySeeded) return;
  if (seedPromise) return seedPromise;

  seedPromise = (async () => {
    try {
      const db = assertSupabase();
      const [floorsRes, roomsRes] = await Promise.all([
        db.from('floors').select('id', { count: 'exact', head: true }),
        db.from('rooms').select('id', { count: 'exact', head: true }),
      ]);

      const floorCount = floorsRes.count ?? 0;
      const roomCount = roomsRes.count ?? 0;

      if (floorCount === 0 && roomCount === 0) {
        logger.info('Database floors/rooms empty — seeding initial Sridevi Residency inventory into Supabase...');
        await db.from('room_categories').upsert(SEED_CATEGORIES, { onConflict: 'id', ignoreDuplicates: true });
        await db.from('floors').upsert(SEED_FLOORS, { onConflict: 'id', ignoreDuplicates: true });
        await db.from('rooms').upsert(SEED_ROOMS, { onConflict: 'id', ignoreDuplicates: true });
        logger.success('Initial categories, floors, and rooms seeded into Supabase');
      }
      inventorySeeded = true;
    } catch (err) {
      logger.warn('Initial inventory seed check skipped/failed:', err.message);
    } finally {
      seedPromise = null;
    }
  })();

  return seedPromise;
}

/**
 * Get IST (Asia/Kolkata) UTC bounds for today's date (YYYY-MM-DD).
 */
function getTodayISTBounds() {
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);
  const istDateStr = istNow.toISOString().split('T')[0];
  const startUtc = new Date(`${istDateStr}T00:00:00.000+05:30`).toISOString();
  const endUtc = new Date(`${istDateStr}T23:59:59.999+05:30`).toISOString();
  return { istDateStr, startUtc, endUtc };
}

module.exports = {
  DEFAULT_RESIDENCY_ID,
  UUID_REGEX,
  assertSupabase,
  unwrap,
  normalizePaymentMode,
  normalizeCategory,
  normalizeFloor,
  normalizeRoom,
  normalizeCustomer,
  normalizeBooking,
  encodeBookingNotes,
  parseBookingNotes,
  ensureInitialInventory,
  getTodayISTBounds,
};
