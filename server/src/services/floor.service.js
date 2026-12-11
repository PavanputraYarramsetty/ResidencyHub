const {
  assertSupabase,
  unwrap,
  UUID_REGEX,
  normalizeCategory,
  normalizeFloor,
  normalizeRoom,
  normalizeBooking,
  ensureInitialInventory,
} = require('./db.helpers');
const { logger } = require('../utils/logger');
const { getCache, setCache, invalidateFloorsCache, invalidateRoomsCache, TTL } = require('./cache.service');
const { NotFoundError, BadRequestError } = require('../utils/errors');

class FloorService {
  /**
   * Fetch all floors with nested rooms, active bookings, and computed occupancy statistics.
   */
  async getFloors(residencyId) {
    const cacheKey = `residency:${residencyId}:floors`;
    const cached = await getCache(cacheKey);
    if (cached) {
      return cached;
    }

    await ensureInitialInventory();
    const db = assertSupabase();

    const [floorsRes, roomsRes, categoriesRes, bookingsRes] = await Promise.all([
      db.from('floors').select('*').order('floor_number', { ascending: true }),
      db.from('rooms').select('*').order('room_number', { ascending: true }),
      db.from('room_categories').select('*').order('price_per_24_hours', { ascending: true }),
      db
        .from('bookings')
        .select('*, customers(*)')
        .eq('status', 'checked_in')
        .order('created_at', { ascending: false }),
    ]);

    const floorsData = unwrap(floorsRes, 'Fetch floors') || [];
    const roomsData = unwrap(roomsRes, 'Fetch rooms') || [];
    const categoriesData = unwrap(categoriesRes, 'Fetch room categories') || [];
    const activeBookingsData = unwrap(bookingsRes, 'Fetch active bookings') || [];

    const categoriesMap = {};
    categoriesData.forEach((c) => {
      const norm = normalizeCategory(c);
      categoriesMap[norm.id] = norm;
    });

    const bookingByRoomId = {};
    activeBookingsData.forEach((b) => {
      if (!bookingByRoomId[b.room_id]) {
        bookingByRoomId[b.room_id] = normalizeBooking(b);
      }
    });

    const floorsWithStats = floorsData.map((rawFloor) => {
      const floor = normalizeFloor(rawFloor);
      const floorRooms = roomsData
        .filter((r) => r.floor_id === floor.id)
        .map((rawRoom) => {
          const room = normalizeRoom(rawRoom);
          const category = categoriesMap[room.category_id] || normalizeCategory({
            id: room.category_id,
            name: 'Standard',
            price_per_24_hours: 1500,
            max_persons: 2,
          });

          const rawBk = bookingByRoomId[room.id] || null;
          let effectiveStatus = room.status || 'available';
          if (rawBk) {
            effectiveStatus = 'occupied';
          } else if (effectiveStatus === 'occupied') {
            effectiveStatus = 'available';
          }

          const activeBk = effectiveStatus === 'occupied' ? rawBk : null;

          return {
            ...room,
            status: effectiveStatus,
            floor_name: floor.floor_name,
            room_categories: category,
            active_booking: activeBk,
          };
        })
        .sort((a, b) => {
          const numA = parseInt(a.room_number, 10);
          const numB = parseInt(b.room_number, 10);
          if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
          return String(a.room_number).localeCompare(String(b.room_number));
        });

      const totalRooms = floorRooms.length;
      const occupiedRooms = floorRooms.filter((r) => r.status === 'occupied').length;
      const availableRooms = floorRooms.filter((r) => r.status === 'available').length;
      const reservedRooms = floorRooms.filter((r) => r.status === 'reserved').length;

      return {
        ...floor,
        rooms: floorRooms,
        stats: { totalRooms, occupiedRooms, availableRooms, reservedRooms },
      };
    });

    await setCache(cacheKey, floorsWithStats, TTL.FLOORS);
    return floorsWithStats;
  }

  /**
   * Create or upsert a floor
   */
  async createFloor({ residencyId, floorNumber, floorName }) {
    if (floorNumber === undefined && !floorName) {
      throw new BadRequestError('floor_number or floor_name is required');
    }

    await ensureInitialInventory();
    const db = assertSupabase();

    const existingAll = unwrap(
      await db.from('floors').select('*').order('floor_number', { ascending: true }),
      'Check existing floors'
    ) || [];

    let resolvedFloorNumber = floorNumber;
    if (resolvedFloorNumber === undefined || resolvedFloorNumber === null || resolvedFloorNumber === '' || isNaN(Number(resolvedFloorNumber))) {
      const maxFloor = existingAll.length > 0 ? Math.max(...existingAll.map((f) => f.floor_number)) : -1;
      resolvedFloorNumber = maxFloor + 1;
    } else {
      resolvedFloorNumber = Number(resolvedFloorNumber);
    }

    const resolvedFloorName =
      (floorName ? String(floorName).trim() : '') ||
      (resolvedFloorNumber === 0 ? 'Ground Floor' : `Floor ${resolvedFloorNumber}`);

    const existingFloor = existingAll.find((f) => f.floor_number === resolvedFloorNumber);

    if (existingFloor) {
      const updated = unwrap(
        await db
          .from('floors')
          .update({ floor_name: resolvedFloorName, updated_at: new Date().toISOString() })
          .eq('id', existingFloor.id)
          .select()
          .single(),
        'Update existing floor'
      );
      await invalidateFloorsCache(residencyId);
      return { floor: { ...normalizeFloor(updated), rooms: [] }, isNew: false };
    }

    const inserted = unwrap(
      await db
        .from('floors')
        .insert({
          floor_number: resolvedFloorNumber,
          floor_name: resolvedFloorName,
        })
        .select()
        .single(),
      'Create floor'
    );

    await invalidateFloorsCache(residencyId);
    logger.success(`Floor created: ${resolvedFloorName} (${resolvedFloorNumber})`);
    return { floor: { ...normalizeFloor(inserted), rooms: [] }, isNew: true };
  }

  /**
   * Update floor details
   */
  async updateFloor({ id, residencyId, floorNumber, floorName }) {
    if (!id) throw new BadRequestError('Floor id is required');
    const db = assertSupabase();

    let targetFloor = null;
    if (UUID_REGEX.test(id)) {
      const res = await db.from('floors').select('*').eq('id', id).maybeSingle();
      targetFloor = unwrap(res, 'Find floor by id');
    } else {
      const cleanNum = parseInt(String(id).replace(/^floor-/, ''), 10);
      if (!isNaN(cleanNum)) {
        const res = await db.from('floors').select('*').eq('floor_number', cleanNum).maybeSingle();
        targetFloor = unwrap(res, 'Find floor by number');
      }
    }

    if (!targetFloor) throw new NotFoundError('Floor not found');

    const updates = { updated_at: new Date().toISOString() };
    if (floorNumber !== undefined && floorNumber !== null && !isNaN(Number(floorNumber))) {
      updates.floor_number = Number(floorNumber);
    }
    if (floorName) {
      updates.floor_name = String(floorName).trim();
    }

    const updated = unwrap(
      await db.from('floors').update(updates).eq('id', targetFloor.id).select().single(),
      'Update floor'
    );

    await invalidateFloorsCache(residencyId);
    return normalizeFloor(updated);
  }

  /**
   * Delete a floor and cascade associated rooms/bookings
   */
  async deleteFloor({ id, residencyId }) {
    if (!id) return { message: 'Floor deleted successfully' };
    const db = assertSupabase();

    let targetFloor = null;
    if (UUID_REGEX.test(id)) {
      const res = await db.from('floors').select('*').eq('id', id).maybeSingle();
      targetFloor = unwrap(res, 'Find floor for deletion');
    } else {
      const cleanNum = parseInt(String(id).replace(/^floor-/, ''), 10);
      if (!isNaN(cleanNum)) {
        const res = await db.from('floors').select('*').eq('floor_number', cleanNum).maybeSingle();
        targetFloor = unwrap(res, 'Find floor by number for deletion');
      }
    }

    if (!targetFloor) {
      await invalidateFloorsCache(residencyId);
      return { message: 'Floor pruned successfully', id };
    }

    const floorRooms = unwrap(
      await db.from('rooms').select('id').eq('floor_id', targetFloor.id),
      'Fetch floor rooms for deletion'
    ) || [];

    const roomIds = floorRooms.map((r) => r.id);
    if (roomIds.length > 0) {
      unwrap(
        await db.from('bookings').delete().in('room_id', roomIds),
        'Delete bookings for floor rooms'
      );
    }

    unwrap(
      await db.from('floors').delete().eq('id', targetFloor.id),
      'Delete floor'
    );

    await invalidateFloorsCache(residencyId);
    await invalidateRoomsCache(residencyId);
    return { message: 'Floor deleted successfully', id: targetFloor.id };
  }
}

module.exports = new FloorService();
