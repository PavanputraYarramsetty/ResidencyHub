const {
  assertSupabase,
  unwrap,
  UUID_REGEX,
  normalizeBooking,
  ensureInitialInventory,
} = require('../services/db.helpers');

async function getBookingStatistics(req, res, next) {
  try {
    await ensureInitialInventory();
    const db = assertSupabase();

    const { from_date, to_date, floor_id, room_id, category_id, status, search } = req.query;

    let query = db
      .from('bookings')
      .select('*, customers(*), rooms(*, room_categories(*), floors(*))')
      .order('created_at', { ascending: false });

    if (status) query = query.eq('status', status);
    if (room_id && UUID_REGEX.test(room_id)) query = query.eq('room_id', room_id);
    if (from_date) query = query.gte('check_in', `${from_date}T00:00:00.000Z`);
    if (to_date) query = query.lte('check_in', `${to_date}T23:59:59.999Z`);

    const rows = unwrap(await query, 'Fetch booking statistics') || [];

    let finalResult = rows.map((raw) => {
      const b = normalizeBooking(raw);
      const cust = b.customers || { full_name: 'Guest', phone: '—' };
      const rm = b.rooms || { room_number: '—' };
      const cat = rm.room_categories || { name: 'Standard' };
      const flr = rm.floors || { floor_name: 'Ground Floor', floor_number: 0 };

      return {
        id: b.id,
        booking_date: b.booking_date,
        check_in: b.check_in,
        check_out: b.check_out,
        billing_units: b.billing_units || 1,
        rate_per_day: b.rate_per_day,
        total_amount: b.total_amount,
        advance_amount: b.advance_amount || 0,
        payment_mode: b.payment_mode || 'upi',
        status: b.status,
        number_of_persons: b.number_of_persons || 1,
        customer_name: cust.full_name,
        customer_phone: cust.phone,
        room_number: rm.room_number,
        floor_name: flr.floor_name,
        floor_id: rm.floor_id,
        category_name: cat.name,
        category_id: rm.category_id,
        created_at: b.created_at,
      };
    });

    if (floor_id) finalResult = finalResult.filter((b) => b.floor_id === floor_id);
    if (category_id) finalResult = finalResult.filter((b) => b.category_id === category_id);
    if (search) {
      const q = search.toLowerCase();
      finalResult = finalResult.filter(
        (b) =>
          b.customer_name?.toLowerCase().includes(q) ||
          b.customer_phone?.includes(q) ||
          b.room_number?.toLowerCase().includes(q)
      );
    }

    res.json({
      total: finalResult.length,
      bookings: finalResult,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getBookingStatistics,
};
