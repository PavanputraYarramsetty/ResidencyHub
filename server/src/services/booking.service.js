const {
  assertSupabase,
  unwrap,
  UUID_REGEX,
  normalizePaymentMode,
  normalizeBooking,
  encodeBookingNotes,
  ensureInitialInventory,
  getTodayISTBounds,
} = require('./db.helpers');
const { computeCheckoutBilling } = require('./billing.service');
const { logger } = require('../utils/logger');
const {
  getCache,
  setCache,
  invalidateBookingsCache,
  invalidateCustomerSearchCache,
  invalidateFloorsCache,
  invalidateRoomsCache,
  TTL,
} = require('./cache.service');
const { NotFoundError, BadRequestError, ConflictError } = require('../utils/errors');

class BookingService {
  /**
   * Resolve a room record by UUID or room_number
   */
  async _resolveRoom(db, roomIdentifier) {
    if (!roomIdentifier) return null;
    if (UUID_REGEX.test(roomIdentifier)) {
      const byId = unwrap(
        await db.from('rooms').select('*, room_categories(*), floors(*)').eq('id', roomIdentifier).maybeSingle(),
        'Find room by id'
      );
      if (byId) return byId;
    }

    const cleanKey = String(roomIdentifier).replace(/^r-/, '').trim();
    const allRooms = unwrap(
      await db.from('rooms').select('*, room_categories(*), floors(*)'),
      'Find room by number'
    ) || [];

    const cleanNoZero = cleanKey.replace(/^0+/, '');
    const targetNum = parseInt(cleanKey, 10);

    return (
      allRooms.find(
        (r) =>
          String(r.room_number) === cleanKey ||
          String(r.room_number).replace(/^0+/, '') === cleanNoZero ||
          (!isNaN(targetNum) && parseInt(r.room_number, 10) === targetNum)
      ) || null
    );
  }

  /**
   * List bookings with filtering and pagination
   */
  async getBookings({ status, room_id, customer_id, from_date, to_date, page = 1, limit = 50 }) {
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.max(1, Math.min(200, Number(limit) || 50));
    const offset = (pageNum - 1) * limitNum;

    await ensureInitialInventory();
    const db = assertSupabase();

    let query = db
      .from('bookings')
      .select('*, customers(*), rooms(*, room_categories(*), floors(*))', { count: 'exact' })
      .order('created_at', { ascending: false });

    if (status) query = query.eq('status', status);
    if (room_id && UUID_REGEX.test(room_id)) query = query.eq('room_id', room_id);
    if (customer_id && UUID_REGEX.test(customer_id)) query = query.eq('customer_id', customer_id);
    if (from_date) query = query.gte('check_in', `${from_date}T00:00:00.000Z`);
    if (to_date) query = query.lte('check_in', `${to_date}T23:59:59.999Z`);

    query = query.range(offset, offset + limitNum - 1);
    const res = await query;
    const rows = unwrap(res, 'Fetch bookings') || [];

    return {
      bookings: rows.map(normalizeBooking),
      total: res.count ?? rows.length,
      page: pageNum,
      limit: limitNum,
    };
  }

  /**
   * Get single booking by ID with customer, room, and floor relations
   */
  async getBooking(id) {
    if (!UUID_REGEX.test(id)) throw new NotFoundError('Booking not found');
    const db = assertSupabase();

    const booking = unwrap(
      await db
        .from('bookings')
        .select('*, customers(*), rooms(*, room_categories(*), floors(*))')
        .eq('id', id)
        .maybeSingle(),
      'Fetch booking'
    );
    if (!booking) throw new NotFoundError('Booking not found');

    return normalizeBooking(booking);
  }

  /**
   * Create a new booking and check in guest (persisted in Supabase)
   */
  async createBooking({
    residencyId,
    userId,
    room_id,
    customer_id,
    no_of_persons,
    rate_per_day,
    full_name,
    phone,
    aadhar_number,
    age,
    gender,
    address,
    no_of_days = 1,
    advance_amount = 0,
    total_amount,
    check_in,
    payment_mode = 'UPI',
    id_proof_url,
    notes,
  }) {
    if (!room_id) {
      throw new BadRequestError('room_id is required');
    }

    await ensureInitialInventory();
    const db = assertSupabase();

    // 1. Resolve Room
    const room = await this._resolveRoom(db, room_id);
    if (!room) {
      throw new NotFoundError('Room not found');
    }
    if (room.status === 'maintenance') {
      throw new ConflictError(`Room ${room.room_number} is currently under maintenance`);
    }

    // Check for existing active booking on this room
    const existingActive = unwrap(
      await db
        .from('bookings')
        .select('id')
        .eq('room_id', room.id)
        .eq('status', 'checked_in')
        .limit(1)
        .maybeSingle(),
      'Check active booking on room'
    );
    if (existingActive) {
      throw new ConflictError(`Room ${room.room_number} is already occupied`);
    }

    // 2. Find or Create Customer
    let targetCust = null;
    if (customer_id && UUID_REGEX.test(customer_id)) {
      targetCust = unwrap(
        await db.from('customers').select('*').eq('id', customer_id).maybeSingle(),
        'Find customer by id'
      );
    }
    if (!targetCust && phone) {
      targetCust = unwrap(
        await db.from('customers').select('*').eq('phone', String(phone).trim()).limit(1).maybeSingle(),
        'Find customer by phone'
      );
    }

    if (targetCust) {
      const custUpdates = { updated_at: new Date().toISOString() };
      if (full_name) custUpdates.full_name = String(full_name).trim();
      if (phone) custUpdates.phone = String(phone).trim();
      if (age !== undefined && age !== null && age !== '') custUpdates.age = Number(age);
      if (gender) custUpdates.gender = gender;
      if (address !== undefined) custUpdates.address = address;
      if (aadhar_number !== undefined) custUpdates.aadhar_number = aadhar_number;
      if (id_proof_url) custUpdates.id_proof_url = id_proof_url;

      targetCust = unwrap(
        await db.from('customers').update(custUpdates).eq('id', targetCust.id).select().single(),
        'Update customer on booking'
      );
    } else {
      targetCust = unwrap(
        await db
          .from('customers')
          .insert({
            full_name: (full_name || 'Guest').trim(),
            phone: (phone || '').trim(),
            aadhar_number: aadhar_number || '',
            age: age ? Number(age) : null,
            gender: gender || 'Male',
            address: address || '',
            id_proof_url: id_proof_url || null,
          })
          .select()
          .single(),
        'Create customer on booking'
      );
    }

    // 3. Compute financial fields
    const catPrice = Number(room.room_categories?.price_per_24_hours ?? 1500);
    const effectiveRate = Number(rate_per_day || catPrice || 1500);
    const effectiveDays = Math.max(1, Number(no_of_days || 1));
    const effectiveAdvance = Math.max(0, Number(advance_amount || 0));
    const effectiveTotal = Number(total_amount || effectiveRate * effectiveDays);
    const effectiveBalance = Math.max(0, effectiveTotal - effectiveAdvance);
    const effectiveCheckIn = check_in || new Date().toISOString();
    const dbPaymentMode = normalizePaymentMode(payment_mode);
    const validUserId = userId && UUID_REGEX.test(userId) ? userId : null;

    // 4. Insert Booking
    const insertedBooking = unwrap(
      await db
        .from('bookings')
        .insert({
          customer_id: targetCust.id,
          room_id: room.id,
          check_in: effectiveCheckIn,
          rate_per_24_hours: effectiveRate,
          billing_units: effectiveDays,
          advance_amount: effectiveAdvance,
          total_amount: effectiveTotal,
          balance_amount: effectiveBalance,
          payment_mode: dbPaymentMode,
          status: 'checked_in',
          id_proof_url: id_proof_url || null,
          notes: encodeBookingNotes(no_of_persons, notes),
          created_by: validUserId,
        })
        .select('*, customers(*), rooms(*, room_categories(*), floors(*))')
        .single(),
      'Create booking'
    );

    // 5. Ensure Room status is occupied (also handled by DB trigger, enforced here)
    unwrap(
      await db
        .from('rooms')
        .update({ status: 'occupied', updated_at: new Date().toISOString() })
        .eq('id', room.id),
      'Mark room occupied'
    );

    // 6. Record advance payment ledger entry if advance > 0
    if (effectiveAdvance > 0) {
      await db.from('payments').insert({
        booking_id: insertedBooking.id,
        amount: effectiveAdvance,
        payment_type: 'advance',
        payment_mode: dbPaymentMode,
        received_by: validUserId,
      });
    }

    logger.success(`Booking persisted to Supabase for room ${room.room_number} (${targetCust.full_name})`);
    await Promise.all([
      invalidateBookingsCache(residencyId),
      invalidateFloorsCache(residencyId),
      invalidateRoomsCache(residencyId),
      invalidateCustomerSearchCache(residencyId),
    ]);

    return normalizeBooking(insertedBooking);
  }

  /**
   * Record check-in timestamp
   */
  async recordCheckIn({ id, checkInTime, residencyId }) {
    if (!UUID_REGEX.test(id)) throw new NotFoundError('Booking not found');
    const db = assertSupabase();
    const resolvedCheckIn = checkInTime || new Date().toISOString();

    const booking = unwrap(
      await db.from('bookings').select('*').eq('id', id).maybeSingle(),
      'Find booking for check-in'
    );
    if (!booking) throw new NotFoundError('Booking not found');
    if (booking.status === 'checked_out') throw new BadRequestError('Booking is already checked out');
    if (booking.status === 'cancelled') throw new BadRequestError('Booking is cancelled');

    const updated = unwrap(
      await db
        .from('bookings')
        .update({
          check_in: resolvedCheckIn,
          status: 'checked_in',
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select('*, customers(*), rooms(*, room_categories(*), floors(*))')
        .single(),
      'Update check-in'
    );

    await db
      .from('rooms')
      .update({ status: 'occupied', updated_at: new Date().toISOString() })
      .eq('id', booking.room_id);

    await Promise.all([
      invalidateBookingsCache(residencyId),
      invalidateFloorsCache(residencyId),
      invalidateRoomsCache(residencyId),
    ]);
    logger.success(`Check-in recorded for booking ${id}`);

    return normalizeBooking(updated);
  }

  /**
   * Record checkout, compute server-side 24-hour slab billing, and release room
   */
  async recordCheckOut({
    id,
    roomId,
    checkOutTime,
    discount_percent,
    discount_amount,
    payment_mode,
    net_total,
    billableDays,
    billable_days,
    residencyId,
    userId,
  }) {
    const db = assertSupabase();
    const resolvedCheckOut = checkOutTime || new Date().toISOString();

    // 1. Locate exact active booking (by booking ID first, then by room ID/number)
    let booking = null;
    if (id && UUID_REGEX.test(id)) {
      booking = unwrap(
        await db.from('bookings').select('*').eq('id', id).maybeSingle(),
        'Find booking by id for checkout'
      );
    }

    let resolvedRoom = null;
    if (!booking) {
      resolvedRoom = await this._resolveRoom(db, roomId || id);
      if (resolvedRoom) {
        booking = unwrap(
          await db
            .from('bookings')
            .select('*')
            .eq('room_id', resolvedRoom.id)
            .eq('status', 'checked_in')
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle(),
          'Find active booking by room for checkout'
        );
      }
    } else {
      resolvedRoom = await this._resolveRoom(db, booking.room_id);
    }

    if (!booking) {
      if (resolvedRoom && resolvedRoom.status === 'occupied') {
        unwrap(
          await db
            .from('rooms')
            .update({ status: 'available', updated_at: new Date().toISOString() })
            .eq('id', resolvedRoom.id),
          'Release occupied room without active booking'
        );
        await Promise.all([
          invalidateBookingsCache(residencyId),
          invalidateFloorsCache(residencyId),
          invalidateRoomsCache(residencyId),
        ]);
        return {
          id: id || 'bk-completed',
          status: 'checked_out',
          total_amount: net_total !== undefined ? Number(net_total) : 0,
          payment_mode: normalizePaymentMode(payment_mode),
          rooms: resolvedRoom,
        };
      }
      throw new NotFoundError('Active booking not found for checkout');
    }

    const rate = Number(booking.rate_per_24_hours ?? 1500);
    const checkInIso = booking.check_in || new Date(Date.now() - 60000).toISOString();

    let computedDays = Number(booking.billing_units || 1);
    let durationHours = 0;
    try {
      const billing = computeCheckoutBilling(checkInIso, resolvedCheckOut, rate);
      computedDays = billing.billableDays;
      durationHours = billing.durationHours;
    } catch {
      computedDays = Math.max(1, Number(booking.billing_units || 1));
    }

    const explicitDays = billable_days ?? billableDays;
    const finalBillableDays = explicitDays !== undefined && explicitDays !== null
      ? Math.max(1, Number(explicitDays))
      : Math.max(Number(booking.billing_units || 1), computedDays);

    const discPct = Number(discount_percent || 0);
    const discAmt = Number(discount_amount || 0);
    const finalTotal = net_total !== undefined && net_total !== null
      ? Math.max(0, Number(net_total))
      : Math.max(0, rate * finalBillableDays - discAmt);

    const dbPaymentMode = normalizePaymentMode(payment_mode || booking.payment_mode);

    const updatedBooking = unwrap(
      await db
        .from('bookings')
        .update({
          check_out: resolvedCheckOut,
          billing_units: finalBillableDays,
          total_amount: finalTotal,
          balance_amount: 0,
          discount_percent: discPct,
          discount_amount: discAmt,
          payment_mode: dbPaymentMode,
          status: 'checked_out',
          updated_at: new Date().toISOString(),
        })
        .eq('id', booking.id)
        .select('*, customers(*), rooms(*, room_categories(*), floors(*))')
        .single(),
      'Update booking on checkout'
    );

    // Ensure ONLY this room is released to available
    unwrap(
      await db
        .from('rooms')
        .update({ status: 'available', updated_at: new Date().toISOString() })
        .eq('id', booking.room_id),
      'Release room on checkout'
    );

    const remainingPaid = Math.max(0, finalTotal - Number(booking.advance_amount || 0));
    if (remainingPaid > 0) {
      const validUserId = userId && UUID_REGEX.test(userId) ? userId : null;
      await db.from('payments').insert({
        booking_id: booking.id,
        amount: remainingPaid,
        payment_type: 'final',
        payment_mode: dbPaymentMode,
        received_by: validUserId,
      });
    }

    await Promise.all([
      invalidateBookingsCache(residencyId),
      invalidateFloorsCache(residencyId),
      invalidateRoomsCache(residencyId),
    ]);

    logger.success(
      `Checkout persisted — Room ${updatedBooking.rooms?.room_number || booking.room_id}: ${finalBillableDays} day(s), ₹${finalTotal}`
    );

    return {
      ...normalizeBooking(updatedBooking),
      billing: {
        billableDays: finalBillableDays,
        totalAmount: finalTotal,
        durationHours,
      },
    };
  }

  /**
   * Cancel an active booking and release room
   */
  async cancelBooking({ id, residencyId }) {
    if (!UUID_REGEX.test(id)) throw new NotFoundError('Booking not found');
    const db = assertSupabase();

    const booking = unwrap(
      await db.from('bookings').select('*').eq('id', id).maybeSingle(),
      'Find booking to cancel'
    );
    if (!booking) throw new NotFoundError('Booking not found');
    if (booking.status === 'checked_out') {
      throw new BadRequestError('Cannot cancel a completed booking');
    }

    const updated = unwrap(
      await db
        .from('bookings')
        .update({ status: 'cancelled', updated_at: new Date().toISOString() })
        .eq('id', id)
        .select('*, customers(*), rooms(*, room_categories(*), floors(*))')
        .single(),
      'Cancel booking'
    );

    await db
      .from('rooms')
      .update({ status: 'available', updated_at: new Date().toISOString() })
      .eq('id', booking.room_id);

    await Promise.all([
      invalidateBookingsCache(residencyId),
      invalidateFloorsCache(residencyId),
      invalidateRoomsCache(residencyId),
    ]);
    logger.success(`Booking ${id} cancelled`);

    return normalizeBooking(updated);
  }

  /**
   * Get today's statistics for dashboard (IST timezone)
   */
  async getTodayStats(residencyId) {
    const cacheKey = `residency:${residencyId}:dashboard:today_stats`;
    const cached = await getCache(cacheKey);
    if (cached) return cached;

    const db = assertSupabase();
    const { startUtc, endUtc } = getTodayISTBounds();

    const [checkInsRes, checkOutsRes] = await Promise.all([
      db
        .from('bookings')
        .select('id', { count: 'exact', head: true })
        .gte('check_in', startUtc)
        .lte('check_in', endUtc),
      db
        .from('bookings')
        .select('id, total_amount, payment_mode')
        .eq('status', 'checked_out')
        .gte('check_out', startUtc)
        .lte('check_out', endUtc),
    ]);

    if (checkInsRes.error) unwrap(checkInsRes, 'Fetch today check-ins');
    const checkOuts = unwrap(checkOutsRes, 'Fetch today check-outs') || [];

    const todayRevenue = checkOuts.reduce((sum, b) => sum + (parseFloat(b.total_amount) || 0), 0);
    const totalCash = checkOuts
      .filter((b) => b.payment_mode === 'cash')
      .reduce((sum, b) => sum + (parseFloat(b.total_amount) || 0), 0);
    const totalUpi = checkOuts
      .filter((b) => b.payment_mode !== 'cash')
      .reduce((sum, b) => sum + (parseFloat(b.total_amount) || 0), 0);

    const result = {
      today_check_ins: checkInsRes.count || 0,
      today_check_outs: checkOuts.length,
      today_revenue: parseFloat(todayRevenue.toFixed(2)),
      total_cash: parseFloat(totalCash.toFixed(2)),
      total_upi: parseFloat(totalUpi.toFixed(2)),
    };

    await setCache(cacheKey, result, TTL.DASHBOARD_STATS);
    return result;
  }
}

module.exports = new BookingService();
