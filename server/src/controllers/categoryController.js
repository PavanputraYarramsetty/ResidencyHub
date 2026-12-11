const roomService = require('../services/room.service');
const { DEFAULT_RESIDENCY_ID } = require('../services/db.helpers');

async function getCategories(req, res, next) {
  try {
    const residencyId = req.profile?.residency_id || DEFAULT_RESIDENCY_ID;
    const categories = await roomService.getCategories(residencyId);
    res.json(categories);
  } catch (err) {
    next(err);
  }
}

async function createCategory(req, res, next) {
  try {
    const residencyId = req.profile?.residency_id || DEFAULT_RESIDENCY_ID;
    const { name, description, max_persons, max_occupancy, price_per_24_hours, base_price, amenities } = req.body;
    const category = await roomService.createCategory({
      residencyId,
      name,
      description,
      base_price: price_per_24_hours ?? base_price,
      max_occupancy: max_persons ?? max_occupancy,
      amenities,
    });
    res.status(201).json(category);
  } catch (err) {
    next(err);
  }
}

async function updateCategory(req, res, next) {
  try {
    const residencyId = req.profile?.residency_id || DEFAULT_RESIDENCY_ID;
    const { id } = req.params;
    const { name, description, max_persons, max_occupancy, price_per_24_hours, base_price, amenities } = req.body;
    const category = await roomService.updateCategory({
      residencyId,
      id,
      name,
      description,
      base_price: price_per_24_hours ?? base_price,
      max_occupancy: max_persons ?? max_occupancy,
      amenities,
    });
    res.json(category);
  } catch (err) {
    next(err);
  }
}

async function deleteCategory(req, res, next) {
  try {
    const residencyId = req.profile?.residency_id || DEFAULT_RESIDENCY_ID;
    const { id } = req.params;
    const result = await roomService.deleteCategory({ residencyId, id });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getCategories,
  createCategory,
  updateCategory,
  deleteCategory,
};
