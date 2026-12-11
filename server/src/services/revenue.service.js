const {
  assertSupabase,
  unwrap,
  normalizeBooking,
  ensureInitialInventory,
} = require('./db.helpers');
const { getCache, setCache, TTL } = require('./cache.service');

class RevenueService {
  /**
   * Compute aggregated revenue summary with date, floor, and category breakdowns from Supabase
   */
  async getRevenueSummary({ residencyId, from_date, to_date, floor_id, category_id, period }) {
    const cacheKey = `residency:${residencyId}:revenue:${from_date || ''}:${to_date || ''}:${floor_id || ''}:${category_id || ''}:${period || ''}`;

    const cached = await getCache(cacheKey);
    if (cached) return cached;

    await ensureInitialInventory();
    const db = assertSupabase();

    let query = db
      .from('bookings')
      .select('*, rooms(*, room_categories(*), floors(*))')
      .eq('status', 'checked_out')
      .order('check_out', { ascending: false });

    if (from_date) query = query.gte('check_out', `${from_date}T00:00:00.000Z`);
    if (to_date) query = query.lte('check_out', `${to_date}T23:59:59.999Z`);

    const rows = unwrap(await query, 'Fetch completed bookings for revenue') || [];

    const enriched = rows
      .map((b) => {
        const norm = normalizeBooking(b);
        return {
          id: norm.id,
          check_out: norm.check_out,
          total_amount: norm.total_amount,
          billable_days: norm.billable_days,
          rate_per_day: norm.rate_per_day,
          rooms: norm.rooms || {
            room_number: '—',
            room_categories: { name: 'Standard' },
            floors: { floor_name: 'Ground Floor', floor_number: 0 },
          },
        };
      })
      .filter((b) => {
        if (floor_id && b.rooms?.floor_id !== floor_id) return false;
        if (category_id && b.rooms?.category_id !== category_id) return false;
        return true;
      });

    const totalRevenue = enriched.reduce((sum, b) => sum + (parseFloat(b.total_amount) || 0), 0);
    const totalBookings = enriched.length;

    const byDate = {};
    enriched.forEach((b) => {
      const date = b.check_out?.split('T')[0] || new Date().toISOString().split('T')[0];
      if (!byDate[date]) byDate[date] = { date, revenue: 0, bookings: 0 };
      byDate[date].revenue += parseFloat(b.total_amount) || 0;
      byDate[date].bookings += 1;
    });

    const byFloor = {};
    enriched.forEach((b) => {
      const floorName = b.rooms?.floors?.floor_name || 'Unknown';
      if (!byFloor[floorName]) byFloor[floorName] = { floor: floorName, revenue: 0, bookings: 0 };
      byFloor[floorName].revenue += parseFloat(b.total_amount) || 0;
      byFloor[floorName].bookings += 1;
    });

    const byCategory = {};
    enriched.forEach((b) => {
      const catName = b.rooms?.room_categories?.name || 'Unknown';
      if (!byCategory[catName]) byCategory[catName] = { category: catName, revenue: 0, bookings: 0 };
      byCategory[catName].revenue += parseFloat(b.total_amount) || 0;
      byCategory[catName].bookings += 1;
    });

    const result = {
      total_revenue: parseFloat(totalRevenue.toFixed(2)),
      total_bookings: totalBookings,
      by_date: Object.values(byDate).sort((a, b) => a.date.localeCompare(b.date)),
      by_floor: Object.values(byFloor),
      by_category: Object.values(byCategory),
      bookings: enriched,
    };

    await setCache(cacheKey, result, TTL.REVENUE);
    return result;
  }
}

module.exports = new RevenueService();
