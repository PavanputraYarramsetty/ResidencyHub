const {
  assertSupabase,
  unwrap,
  UUID_REGEX,
  normalizeCustomer,
  normalizeBooking,
} = require('./db.helpers');
const { logger } = require('../utils/logger');
const {
  getCache,
  setCache,
  invalidateCustomerSearchCache,
  invalidateFloorsCache,
  invalidateRoomsCache,
  invalidateBookingsCache,
  TTL,
} = require('./cache.service');
const { NotFoundError, BadRequestError, ConflictError } = require('../utils/errors');

class CustomerService {
  /**
   * List customers with pagination and optional search filter
   */
  async getCustomers({ residencyId, search, page = 1, limit = 50 }) {
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.max(1, Math.min(200, Number(limit) || 50));
    const offset = (pageNum - 1) * limitNum;

    const db = assertSupabase();
    let query = db
      .from('customers')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false });

    const cleanSearch = (search || '').trim().replace(/[,()]/g, '');
    if (cleanSearch) {
      query = query.or(`full_name.ilike.%${cleanSearch}%,phone.ilike.%${cleanSearch}%`);
    }

    query = query.range(offset, offset + limitNum - 1);
    const res = await query;
    const rows = unwrap(res, 'Fetch customers') || [];

    return {
      customers: rows.map(normalizeCustomer),
      total: res.count ?? rows.length,
      page: pageNum,
      limit: limitNum,
    };
  }

  /**
   * Autosuggest customer search by phone or name with caching
   */
  async searchCustomers({ residencyId, query: q }) {
    const normalized = (q || '').trim().toLowerCase().replace(/[,()]/g, '');
    const cacheKey = `residency:${residencyId}:customers:search:${normalized}`;

    const cached = await getCache(cacheKey);
    if (cached) return cached;

    const db = assertSupabase();
    let dbQuery = db
      .from('customers')
      .select('id, full_name, phone, age, gender, address, aadhar_number, id_proof_url')
      .order('created_at', { ascending: false })
      .limit(15);

    if (normalized) {
      dbQuery = dbQuery.or(`phone.ilike.%${normalized}%,full_name.ilike.%${normalized}%`);
    }

    const rows = unwrap(await dbQuery, 'Search customers') || [];
    const matched = rows.map((c) => ({
      id: c.id,
      full_name: c.full_name,
      phone: c.phone,
      age: c.age,
      gender: c.gender || 'Male',
      address: c.address,
      aadhar_number: c.aadhar_number,
    }));

    await setCache(cacheKey, matched, TTL.CUSTOMER_SEARCH);
    return matched;
  }

  /**
   * Get single customer with booking history
   */
  async getCustomer({ residencyId, id }) {
    if (!UUID_REGEX.test(id)) throw new NotFoundError('Customer not found');
    const db = assertSupabase();

    const customer = unwrap(
      await db.from('customers').select('*').eq('id', id).maybeSingle(),
      'Fetch customer'
    );
    if (!customer) throw new NotFoundError('Customer not found');

    const bookingsRaw = unwrap(
      await db
        .from('bookings')
        .select('*, rooms(*, room_categories(*), floors(*))')
        .eq('customer_id', id)
        .order('created_at', { ascending: false }),
      'Fetch customer booking history'
    ) || [];

    const bookingHistory = bookingsRaw.map((b) => normalizeBooking({ ...b, customers: customer }));

    return {
      ...normalizeCustomer(customer),
      booking_history: bookingHistory,
    };
  }

  /**
   * Create a new customer
   */
  async createCustomer({
    residencyId,
    full_name,
    phone,
    age,
    gender,
    address,
    aadhar_number,
    aadhar_photo_url,
    id_proof_url,
  }) {
    if (!full_name || !phone) {
      throw new BadRequestError('full_name and phone are required');
    }

    const db = assertSupabase();
    const cleanPhone = String(phone).trim();

    const existing = unwrap(
      await db.from('customers').select('id').eq('phone', cleanPhone).limit(1).maybeSingle(),
      'Check duplicate customer phone'
    );
    if (existing) {
      throw new ConflictError('Customer with this phone number already exists');
    }

    const inserted = unwrap(
      await db
        .from('customers')
        .insert({
          full_name: String(full_name).trim(),
          phone: cleanPhone,
          age: age ? Number(age) : null,
          gender: gender || 'Male',
          address: address || '',
          aadhar_number: aadhar_number || '',
          id_proof_url: id_proof_url || aadhar_photo_url || null,
        })
        .select()
        .single(),
      'Create customer'
    );

    logger.success(`Customer created: ${full_name} (${cleanPhone})`);
    await invalidateCustomerSearchCache(residencyId);
    return normalizeCustomer(inserted);
  }

  /**
   * Update an existing customer
   */
  async updateCustomer({
    residencyId,
    id,
    full_name,
    phone,
    age,
    gender,
    address,
    aadhar_number,
    aadhar_photo_url,
    id_proof_url,
  }) {
    if (!UUID_REGEX.test(id)) throw new NotFoundError('Customer not found');
    const db = assertSupabase();

    const updates = { updated_at: new Date().toISOString() };
    if (full_name !== undefined) updates.full_name = String(full_name).trim();
    if (phone !== undefined) updates.phone = String(phone).trim();
    if (age !== undefined) updates.age = age ? Number(age) : null;
    if (gender !== undefined) updates.gender = gender;
    if (address !== undefined) updates.address = address;
    if (aadhar_number !== undefined) updates.aadhar_number = aadhar_number;
    if (id_proof_url !== undefined || aadhar_photo_url !== undefined) {
      updates.id_proof_url = id_proof_url ?? aadhar_photo_url;
    }

    const updated = unwrap(
      await db.from('customers').update(updates).eq('id', id).select().maybeSingle(),
      'Update customer'
    );
    if (!updated) throw new NotFoundError('Customer not found');

    await invalidateCustomerSearchCache(residencyId);
    return normalizeCustomer(updated);
  }

  /**
   * Find existing customer by phone or create new
   */
  async findOrCreateCustomer({
    residencyId,
    full_name,
    phone,
    age,
    gender,
    address,
    aadhar_number,
    aadhar_photo_url,
    id_proof_url,
  }) {
    if (!full_name || !phone) {
      throw new BadRequestError('full_name and phone are required');
    }

    const db = assertSupabase();
    const cleanPhone = String(phone).trim();

    const existing = unwrap(
      await db.from('customers').select('*').eq('phone', cleanPhone).limit(1).maybeSingle(),
      'Find customer by phone'
    );

    if (existing) {
      const updates = { updated_at: new Date().toISOString() };
      if (full_name) updates.full_name = String(full_name).trim();
      if (age) updates.age = Number(age);
      if (gender) updates.gender = gender;
      if (address) updates.address = address;
      if (aadhar_number) updates.aadhar_number = aadhar_number;
      if (id_proof_url || aadhar_photo_url) updates.id_proof_url = id_proof_url || aadhar_photo_url;

      const updated = unwrap(
        await db.from('customers').update(updates).eq('id', existing.id).select().single(),
        'Update existing customer'
      );

      await invalidateCustomerSearchCache(residencyId);
      return { customer: normalizeCustomer(updated), isNew: false };
    }

    const inserted = unwrap(
      await db
        .from('customers')
        .insert({
          full_name: String(full_name).trim(),
          phone: cleanPhone,
          age: age ? Number(age) : null,
          gender: gender || 'Male',
          address: address || '',
          aadhar_number: aadhar_number || '',
          id_proof_url: id_proof_url || aadhar_photo_url || null,
        })
        .select()
        .single(),
      'Create new customer'
    );

    await invalidateCustomerSearchCache(residencyId);
    logger.success(`New customer created: ${full_name} (${cleanPhone})`);
    return { customer: normalizeCustomer(inserted), isNew: true };
  }

  /**
   * Delete customer, release any active rooms, and cascade bookings
   */
  async deleteCustomer({ residencyId, id }) {
    if (!UUID_REGEX.test(id)) return { message: 'Customer deleted successfully' };
    const db = assertSupabase();

    const activeBks = unwrap(
      await db.from('bookings').select('room_id').eq('customer_id', id).eq('status', 'checked_in'),
      'Check active customer bookings'
    ) || [];

    const activeRoomIds = [...new Set(activeBks.map((b) => b.room_id).filter(Boolean))];

    unwrap(await db.from('customers').delete().eq('id', id), 'Delete customer');

    if (activeRoomIds.length > 0) {
      await db
        .from('rooms')
        .update({ status: 'available', updated_at: new Date().toISOString() })
        .in('id', activeRoomIds);
    }

    await Promise.all([
      invalidateCustomerSearchCache(residencyId),
      invalidateFloorsCache(residencyId),
      invalidateRoomsCache(residencyId),
      invalidateBookingsCache(residencyId),
    ]);

    return { message: 'Customer deleted successfully' };
  }
}

module.exports = new CustomerService();
