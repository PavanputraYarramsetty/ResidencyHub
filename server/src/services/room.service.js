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
const {
  getCache,
  setCache,
  invalidateRoomsCache,
  invalidateFloorsCache,
  invalidateCategoriesCache,
  TTL,
} = require('./cache.service');
const { NotFoundError, BadRequestError, ConflictError } = require('../utils/errors');

class RoomService {
  /**
   * Fetch all rooms, optionally filtered by floor_id
   */
  async getRooms({ residencyId, floorId }) {
    const cacheKey = `residency:${residencyId}:rooms:${floorId || 'all'}`;
    const cached = await getCache(cacheKey);
    if (cached) return cached;

    await ensureInitialInventory();
    const db = assertSupabase();

    let resolvedFloorId = floorId;
    if (floorId && !UUID_REGEX.test(floorId)) {
      const parsedNum = parseInt(String(floorId).replace(/^floor-/, ''), 10);
      if (!isNaN(parsedNum)) {
        const flr = unwrap(
          await db.from('floors').select('id').eq('floor_number', parsedNum).maybeSingle(),
          'Resolve floor number'
        );
        resolvedFloorId = flr?.id || null;
      }
    }

    let query = db.from('rooms').select('*, room_categories(*), floors(*)');
    if (resolvedFloorId && UUID_REGEX.test(resolvedFloorId)) {
      query = query.eq('floor_id', resolvedFloorId);
    }

    const roomsData = unwrap(await query, 'Fetch rooms') || [];

    const enrichedRooms = roomsData
      .map((r) => normalizeRoom(r))
      .sort((a, b) => {
        const numA = parseInt(a.room_number, 10);
        const numB = parseInt(b.room_number, 10);
        if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
        return String(a.room_number).localeCompare(String(b.room_number));
      });

    await setCache(cacheKey, enrichedRooms, TTL.ROOMS);
    return enrichedRooms;
  }

  /**
   * Fetch a single room by ID or room_number, including its active booking
   */
  async getRoom({ residencyId, id }) {
    const cacheKey = `residency:${residencyId}:room:${id}`;
    const cached = await getCache(cacheKey);
    if (cached) return cached;

    await ensureInitialInventory();
    const db = assertSupabase();

    let room = null;
    if (UUID_REGEX.test(id)) {
      room = unwrap(
        await db.from('rooms').select('*, room_categories(*), floors(*)').eq('id', id).maybeSingle(),
        'Fetch room by id'
      );
    } else {
      const cleanNum = String(id).replace(/^r-/, '');
      room = unwrap(
        await db.from('rooms').select('*, room_categories(*), floors(*)').eq('room_number', cleanNum).maybeSingle(),
        'Fetch room by number'
      );
    }

    if (!room) throw new NotFoundError('Room not found');

    const activeBkRaw = unwrap(
      await db
        .from('bookings')
        .select('*, customers(*)')
        .eq('room_id', room.id)
        .eq('status', 'checked_in')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
      'Fetch active room booking'
    );

    const activeBooking = activeBkRaw ? normalizeBooking(activeBkRaw) : null;
    const normRoom = normalizeRoom(room);
    if (activeBooking) {
      normRoom.status = 'occupied';
    } else if (normRoom.status === 'occupied') {
      normRoom.status = 'available';
    }

    const result = {
      ...normRoom,
      active_booking: activeBooking,
    };

    await setCache(cacheKey, result, TTL.ROOMS);
    return result;
  }

  /**
   * Create or update a room with automatic floor and category resolution
   */
  async createRoom({ residencyId, floor_id, room_number, category_id, category_name, base_price, category }) {
    if (!room_number) {
      throw new BadRequestError('room_number is required');
    }

    await ensureInitialInventory();
    const db = assertSupabase();
    const trimmedRoomNum = String(room_number).trim();

    // 1. Resolve Target Floor
    const allFloors = unwrap(
      await db.from('floors').select('*').order('floor_number', { ascending: true }),
      'Fetch floors for room creation'
    ) || [];

    let targetFloor = allFloors.find((f) => f.id === floor_id);
    if (!targetFloor && floor_id) {
      const parsedFloorNum = parseInt(String(floor_id).replace(/^floor-/, ''), 10);
      if (!isNaN(parsedFloorNum)) {
        targetFloor = allFloors.find((f) => f.floor_number === parsedFloorNum);
      }
    }
    if (!targetFloor) {
      if (allFloors.length > 0) {
        targetFloor = allFloors[0];
      } else {
        targetFloor = unwrap(
          await db.from('floors').insert({ floor_number: 0, floor_name: 'Ground Floor' }).select().single(),
          'Create default ground floor'
        );
      }
    }

    // 2. Resolve Category
    const allCategories = unwrap(
      await db.from('room_categories').select('*').order('price_per_24_hours', { ascending: true }),
      'Fetch categories for room creation'
    ) || [];

    const catName = (
      category_name ||
      category?.name ||
      (typeof category_id === 'string' && !UUID_REGEX.test(category_id) ? category_id : '')
    ).trim();
    const catPrice = Number(base_price || category?.base_price || 1500);

    let targetCat = allCategories.find((c) => c.id === category_id);
    if (!targetCat && catName) {
      targetCat = allCategories.find((c) => c.name.toLowerCase() === catName.toLowerCase());
      if (!targetCat) {
        targetCat = unwrap(
          await db
            .from('room_categories')
            .insert({
              name: catName,
              price_per_24_hours: catPrice > 0 ? catPrice : 1500,
              max_persons: 2,
            })
            .select()
            .single(),
          'Create category during room creation'
        );
      }
    }
    if (!targetCat) targetCat = allCategories[0];

    // 3. Check if room_number already exists
    const existingRoom = unwrap(
      await db.from('rooms').select('*').eq('room_number', trimmedRoomNum).maybeSingle(),
      'Check existing room number'
    );

    let savedRoom;
    if (existingRoom) {
      if (existingRoom.status === 'occupied') {
        throw new ConflictError(`Room ${trimmedRoomNum} already exists and is currently occupied`);
      }
      savedRoom = unwrap(
        await db
          .from('rooms')
          .update({
            floor_id: targetFloor.id,
            category_id: targetCat.id,
            status: 'available',
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingRoom.id)
          .select()
          .single(),
        'Update existing room'
      );
    } else {
      savedRoom = unwrap(
        await db
          .from('rooms')
          .insert({
            floor_id: targetFloor.id,
            category_id: targetCat.id,
            room_number: trimmedRoomNum,
            status: 'available',
          })
          .select()
          .single(),
        'Insert new room'
      );
    }

    await Promise.all([invalidateRoomsCache(residencyId), invalidateFloorsCache(residencyId)]);
    logger.success(`Room created/updated: ${trimmedRoomNum}`);

    return {
      ...normalizeRoom(savedRoom),
      room_categories: normalizeCategory(targetCat),
      floors: normalizeFloor(targetFloor),
    };
  }

  /**
   * Update room details
   */
  async updateRoom({ residencyId, id, room_number, category_id, floor_id, status, category_name, base_price }) {
    if (!id) throw new BadRequestError('Room id is required');
    const db = assertSupabase();

    let targetRoom = null;
    if (UUID_REGEX.test(id)) {
      targetRoom = unwrap(
        await db.from('rooms').select('*').eq('id', id).maybeSingle(),
        'Find room by id'
      );
    } else {
      const cleanNum = String(id).replace(/^r-/, '');
      targetRoom = unwrap(
        await db.from('rooms').select('*').eq('room_number', cleanNum).maybeSingle(),
        'Find room by number'
      );
    }

    if (!targetRoom) throw new NotFoundError('Room not found');

    const updates = { updated_at: new Date().toISOString() };
    if (room_number) updates.room_number = String(room_number).trim();
    if (category_id && UUID_REGEX.test(category_id)) updates.category_id = category_id;
    if (floor_id && UUID_REGEX.test(floor_id)) updates.floor_id = floor_id;
    if (status) updates.status = status;

    if (!category_id && category_name) {
      const catName = String(category_name).trim();
      const allCats = unwrap(await db.from('room_categories').select('*'), 'Fetch categories') || [];
      let matchedCat = allCats.find((c) => c.name.toLowerCase() === catName.toLowerCase());
      if (!matchedCat) {
        matchedCat = unwrap(
          await db
            .from('room_categories')
            .insert({
              name: catName,
              price_per_24_hours: Number(base_price) || 1500,
              max_persons: 2,
            })
            .select()
            .single(),
          'Create category during room update'
        );
      }
      updates.category_id = matchedCat.id;
    }

    const updated = unwrap(
      await db
        .from('rooms')
        .update(updates)
        .eq('id', targetRoom.id)
        .select('*, room_categories(*), floors(*)')
        .single(),
      'Update room'
    );

    await Promise.all([invalidateRoomsCache(residencyId), invalidateFloorsCache(residencyId)]);
    return normalizeRoom(updated);
  }

  /**
   * Delete room and cascade delete associated bookings
   */
  async deleteRoom({ residencyId, id }) {
    if (!id) return { message: 'Room deleted successfully' };
    const db = assertSupabase();

    let targetRoom = null;
    if (UUID_REGEX.test(id)) {
      targetRoom = unwrap(await db.from('rooms').select('*').eq('id', id).maybeSingle(), 'Find room for delete');
    } else {
      const cleanNum = String(id).replace(/^r-/, '');
      targetRoom = unwrap(
        await db.from('rooms').select('*').eq('room_number', cleanNum).maybeSingle(),
        'Find room by number for delete'
      );
    }

    if (!targetRoom) {
      await Promise.all([invalidateRoomsCache(residencyId), invalidateFloorsCache(residencyId)]);
      return { message: 'Room pruned successfully', id };
    }

    unwrap(await db.from('bookings').delete().eq('room_id', targetRoom.id), 'Delete room bookings');
    unwrap(await db.from('rooms').delete().eq('id', targetRoom.id), 'Delete room');

    await Promise.all([invalidateRoomsCache(residencyId), invalidateFloorsCache(residencyId)]);
    return { message: 'Room deleted successfully', id: targetRoom.id };
  }

  /**
   * Get all room categories
   */
  async getCategories(residencyId) {
    const cacheKey = `residency:${residencyId}:room_categories`;
    const cached = await getCache(cacheKey);
    if (cached) return cached;

    await ensureInitialInventory();
    const db = assertSupabase();

    const rows = unwrap(
      await db.from('room_categories').select('*').order('price_per_24_hours', { ascending: true }),
      'Fetch room categories'
    ) || [];

    const normalized = rows.map(normalizeCategory);
    await setCache(cacheKey, normalized, TTL.CATEGORIES);
    return normalized;
  }

  /**
   * Create a room category
   */
  async createCategory({ residencyId, name, description, base_price, max_occupancy, amenities }) {
    if (!name || !base_price) {
      throw new BadRequestError('name and base_price are required');
    }

    const db = assertSupabase();
    const catName = String(name).trim();
    const price = Number(base_price) || 1500;
    const maxPersons = Number(max_occupancy) || 2;

    const allCats = unwrap(await db.from('room_categories').select('*'), 'Check existing categories') || [];
    const existingCat = allCats.find((c) => c.name.toLowerCase() === catName.toLowerCase());

    if (existingCat) {
      const updated = unwrap(
        await db
          .from('room_categories')
          .update({
            price_per_24_hours: price,
            max_persons: maxPersons,
            ...(description !== undefined ? { description } : {}),
            ...(amenities !== undefined ? { amenities } : {}),
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingCat.id)
          .select()
          .single(),
        'Update existing category'
      );
      await invalidateCategoriesCache(residencyId);
      return normalizeCategory(updated);
    }

    const inserted = unwrap(
      await db
        .from('room_categories')
        .insert({
          name: catName,
          description: description || null,
          price_per_24_hours: price,
          max_persons: maxPersons,
          amenities: Array.isArray(amenities) ? amenities : ['TV', 'Attached Bathroom'],
        })
        .select()
        .single(),
      'Create room category'
    );

    await invalidateCategoriesCache(residencyId);
    logger.success(`Category created: ${catName}`);
    return normalizeCategory(inserted);
  }

  /**
   * Update a room category
   */
  async updateCategory({ residencyId, id, name, description, base_price, max_occupancy, amenities }) {
    const db = assertSupabase();
    const existing = unwrap(
      await db.from('room_categories').select('*').eq('id', id).maybeSingle(),
      'Find category'
    );
    if (!existing) throw new NotFoundError('Category not found');

    const updates = { updated_at: new Date().toISOString() };
    if (name) updates.name = String(name).trim();
    if (base_price !== undefined) updates.price_per_24_hours = Number(base_price);
    if (max_occupancy !== undefined) updates.max_persons = Number(max_occupancy);
    if (description !== undefined) updates.description = description;
    if (amenities !== undefined) updates.amenities = amenities;

    const updated = unwrap(
      await db.from('room_categories').update(updates).eq('id', id).select().single(),
      'Update category'
    );

    await invalidateCategoriesCache(residencyId);
    return normalizeCategory(updated);
  }

  /**
   * Delete a room category (reassigns dependent rooms first)
   */
  async deleteCategory({ residencyId, id }) {
    const db = assertSupabase();
    const allCats = unwrap(await db.from('room_categories').select('*'), 'Fetch categories for deletion') || [];
    const target = allCats.find((c) => c.id === id);
    if (!target) return { message: 'Category pruned successfully' };

    const fallbackCat = allCats.find((c) => c.id !== id) || null;
    if (!fallbackCat) {
      throw new BadRequestError('Cannot delete the only remaining room category');
    }

    unwrap(
      await db.from('rooms').update({ category_id: fallbackCat.id }).eq('category_id', id),
      'Reassign rooms before category delete'
    );

    unwrap(
      await db.from('room_categories').delete().eq('id', id),
      'Delete category'
    );

    await invalidateCategoriesCache(residencyId);
    return { message: 'Category deleted successfully' };
  }
}

module.exports = new RoomService();
