const router = require('express').Router();
const auth = require('../middleware/auth');

const rateFields = 'id, name, trade, unit, unit_pence AS "unitPence"';
const units = new Set(['each', 'm', 'm²', 'm³', 'kg', 'L', 'bag', 'box', 'pack', 'tub', 'hour', 'day']);

function readRate(body) {
  const {name, trade, unit, unitPence} = body || {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 ||
      typeof trade !== 'string' || !trade.trim() || trade.trim().length > 60 ||
      !units.has(unit) || !Number.isInteger(unitPence) || unitPence < 0 || unitPence > 10000000) return null;
  return [name.trim(), trade.trim(), unit, unitPence];
}

router.use(auth, (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.user.guest) return res.status(403).json({error:'Sign in to save your own rates.'});
  next();
});

router.get('/', async (req, res, next) => {
  try {
    const result = await req.app.locals.pool.query(
      'SELECT ' + rateFields + ' FROM cost_library_rates WHERE user_id=$1 ORDER BY name, id',
      [req.user.id]
    );
    res.json(result.rows);
  } catch (error) { next(error); }
});

router.post('/', async (req, res, next) => {
  const rate = readRate(req.body);
  if (!rate) return res.status(400).json({error:'Enter an item, trade, unit and valid price.'});
  try {
    const result = await req.app.locals.pool.query(
      'INSERT INTO cost_library_rates (user_id, name, trade, unit, unit_pence) VALUES ($1,$2,$3,$4,$5) RETURNING ' + rateFields,
      [req.user.id, ...rate]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) { next(error); }
});

router.patch('/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  const rate = readRate(req.body);
  if (!rate || !Number.isSafeInteger(id) || id < 1 || id > 2147483647) {
    return res.status(400).json({error:'Check the item details and price.'});
  }
  try {
    const result = await req.app.locals.pool.query(
      'UPDATE cost_library_rates SET name=$3, trade=$4, unit=$5, unit_pence=$6 WHERE user_id=$1 AND id=$2 RETURNING ' + rateFields,
      [req.user.id, id, ...rate]
    );
    if (!result.rows[0]) return res.status(404).json({error:'Rate not found.'});
    res.json(result.rows[0]);
  } catch (error) { next(error); }
});

router.use((error, req, res, next) => {
  console.error('Cost Library:', error.message);
  res.status(500).json({error:'Could not load or save rates right now. Try again.'});
});

module.exports = router;
