import { randomUUID } from 'crypto';
import { mkdir, unlink, writeFile } from 'fs/promises';
import { join, resolve, sep } from 'path';
import sharp from 'sharp';
import { toDeterministicUuid } from '../utils/common.utils.js';
import { FastifyRequest, FastifyReply } from 'fastify';
import { config } from '../config/index.js';
import { getDbPool } from '../db/connection.js';
import { bizIdOf, buildUpdate, tableCols, touchSets, FieldSpec } from '../utils/edit.utils.js';

const MAX_ITEM_PHOTO_BYTES = 5 * 1024 * 1024;
const ITEM_PHOTO_SIZE = 800;
const LOCAL_ITEM_PHOTO = /^\/uploads\/items\/([A-Za-z0-9-]+)\/([A-Za-z0-9-]+\.webp)$/;
const ACCEPTED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

type PhotoInput = { provided: boolean; value?: string; error?: string };

function photoInputFrom(body: any): PhotoInput {
  const key = ['photoPath', 'photoUrl', 'photo_url'].find((k) => body?.[k] !== undefined);
  if (!key) return { provided: false };
  const raw = body[key];
  if (raw === null) return { provided: true, value: '' };
  const value = String(raw).trim();
  if (!value) return { provided: true, value: '' };
  if (value.length > 500) return { provided: true, error: 'Photo path is too long.' };
  if (/^data:image\//i.test(value)) {
    return { provided: true, error: 'Base64 photos are not accepted. Upload the image with POST /api/v1/items/:id/photo first.' };
  }
  if (!LOCAL_ITEM_PHOTO.test(value) && !/^https:\/\/[^\s]+$/i.test(value)) {
    return { provided: true, error: 'Photo must be an https URL or a path returned by the item photo upload endpoint.' };
  }
  return { provided: true, value };
}

function localPhotoFile(photoUrl: string): string | null {
  const match = LOCAL_ITEM_PHOTO.exec(photoUrl || '');
  if (!match) return null;
  const root = resolve(config.uploadDir);
  const file = resolve(root, 'items', match[1], match[2]);
  return file.startsWith(root + sep) ? file : null;
}

async function removeLocalPhotoFile(photoUrl: string): Promise<void> {
  const file = localPhotoFile(photoUrl);
  if (!file) return;
  await unlink(file).catch(() => {});
}

export async function getItemsHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const access = (req as any).businessAccess;
    const businessId = access?.businessId || (req.headers['x-business-id'] as string) || (req.query as any)?.businessId;
    const pool = getDbPool();

    const query = businessId
      ? `SELECT * FROM items WHERE business_id = $1 ORDER BY created_at DESC`
      : `SELECT * FROM items ORDER BY created_at DESC LIMIT 100`;
    const params = businessId ? [businessId] : [];

    const res = await pool.query(query, params);

    return reply.send({
      success: true,
      items: res.rows.map((i: any) => ({
        id: i.id,
        businessId: i.business_id,
        name: i.name,
        sku: i.sku || '',
        barcode: i.barcode || '',
        barcodeMode: i.barcode_mode || 'same',
        unit: i.unit || 'Pcs',
        category: i.category || 'General',
        hsnSac: i.hsn_sac || '',
        location: i.location || '',
        photoPath: i.photo_url || '',
        purchasePrice: parseFloat(i.purchase_price || 0),
        sellingPrice: parseFloat(i.selling_price || 0),
        salePriceTaxMode: i.sale_price_tax_mode || 'withoutTax',
        purchasePriceTaxMode: i.purchase_price_tax_mode || 'withoutTax',
        discountOnSalePrice: parseFloat(i.discount_on_sale_price || 0),
        discountType: i.discount_type || 'percentage',
        taxRateLabel: i.tax_rate_label || 'None',
        taxRatePercent: parseFloat(i.tax_rate_percent || 0),
        stock: parseInt(i.stock || 0, 10),
        minStockAlert: parseInt(i.min_stock_alert || 5, 10),
        itemNumber: i.item_number,
        itemCode: i.item_code || (i.item_number ? `ITM-${i.item_number}` : null),
        createdAt: i.created_at
      }))
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to fetch items.' });
  }
}

export async function getItemByIdHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    const access = (req as any).businessAccess;
    const businessId = access?.businessId || (req.headers['x-business-id'] as string) || (req.query as any)?.businessId;
    const pool = getDbPool();

    const query = businessId
      ? `SELECT * FROM items WHERE id = $1 AND business_id = $2 LIMIT 1`
      : `SELECT * FROM items WHERE id = $1 LIMIT 1`;
    const params = businessId ? [id, businessId] : [id];

    const res = await pool.query(query, params);
    if (res.rows.length === 0) {
      return reply.status(404).send({ success: false, message: 'Item not found.' });
    }

    const i = res.rows[0];
    return reply.send({
      success: true,
      item: {
        id: i.id,
        businessId: i.business_id,
        name: i.name,
        sku: i.sku || '',
        barcode: i.barcode || '',
        barcodeMode: i.barcode_mode || 'same',
        unit: i.unit || 'Pcs',
        category: i.category || 'General',
        hsnSac: i.hsn_sac || '',
        location: i.location || '',
        photoPath: i.photo_url || '',
        purchasePrice: parseFloat(i.purchase_price || 0),
        sellingPrice: parseFloat(i.selling_price || 0),
        salePriceTaxMode: i.sale_price_tax_mode || 'withoutTax',
        purchasePriceTaxMode: i.purchase_price_tax_mode || 'withoutTax',
        discountOnSalePrice: parseFloat(i.discount_on_sale_price || 0),
        discountType: i.discount_type || 'percentage',
        taxRateLabel: i.tax_rate_label || 'None',
        taxRatePercent: parseFloat(i.tax_rate_percent || 0),
        stock: parseInt(i.stock || 0, 10),
        minStockAlert: parseInt(i.min_stock_alert || 5, 10),
        itemNumber: i.item_number,
        itemCode: i.item_code || (i.item_number ? `ITM-${i.item_number}` : null),
        createdAt: i.created_at
      }
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to fetch item.' });
  }
}

export async function createItemHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const body = (req.body as any) || {};
    const {
      businessId,
      name,
      sku,
      barcode,
      unit,
      category,
      hsnSac,
      location,
      purchasePrice,
      sellingPrice,
      salePriceTaxMode,
      purchasePriceTaxMode,
      discountOnSalePrice,
      discountType,
      taxRateLabel,
      taxRatePercent,
      stock,
      minStockAlert
    } = body;

    const access = (req as any).businessAccess;
    const activeBiz = access?.businessId || businessId || (req.headers['x-business-id'] as string);
    if (!name || !activeBiz) {
      return reply.status(400).send({ success: false, message: 'Item name and businessId are required.' });
    }
    const photo = photoInputFrom(body);
    if (photo.error) {
      return reply.status(400).send({ success: false, message: photo.error });
    }
    const photoUrl = photo.provided ? photo.value || null : null;

    const pool = getDbPool();
    const explicitId = body.id ? toDeterministicUuid(body.id) : null;

    // Check if item already exists by ID or by exact name for this business
    let existingQuery = 'SELECT * FROM items WHERE business_id = $1 AND (LOWER(TRIM(name)) = LOWER(TRIM($2))';
    const checkParams: any[] = [activeBiz, name.trim()];
    if (explicitId) {
      existingQuery += ' OR id = $3';
      checkParams.push(explicitId);
    }
    existingQuery += ') ORDER BY created_at ASC LIMIT 1';

    const existingRes = await pool.query(existingQuery, checkParams);
    if (existingRes.rows.length > 0) {
      // UPDATE existing item and preserve existing item_number and item_code!
      const targetId = existingRes.rows[0].id;
      const updateRes = await pool.query(
        `UPDATE items SET
          name = $1,
          sku = COALESCE($2, sku),
          barcode = COALESCE($3, barcode),
          unit = COALESCE($4, unit),
          category = COALESCE($5, category),
          hsn_sac = COALESCE($6, hsn_sac),
          location = COALESCE($7, location),
          purchase_price = COALESCE($8, purchase_price),
          selling_price = COALESCE($9, selling_price),
          sale_price_tax_mode = COALESCE($10, sale_price_tax_mode),
          purchase_price_tax_mode = COALESCE($11, purchase_price_tax_mode),
          discount_on_sale_price = COALESCE($12, discount_on_sale_price),
          discount_type = COALESCE($13, discount_type),
          tax_rate_label = COALESCE($14, tax_rate_label),
          tax_rate_percent = COALESCE($15, tax_rate_percent),
          stock = COALESCE($16, stock),
          min_stock_alert = COALESCE($17, min_stock_alert),
          photo_url = COALESCE($20, photo_url),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $18 AND business_id = $19
        RETURNING *`,
        [
          name,
          sku || null,
          barcode || null,
          unit || null,
          category || null,
          hsnSac || null,
          location || null,
          purchasePrice !== undefined ? purchasePrice : null,
          sellingPrice !== undefined ? sellingPrice : null,
          salePriceTaxMode || null,
          purchasePriceTaxMode || null,
          discountOnSalePrice !== undefined ? discountOnSalePrice : null,
          discountType || null,
          taxRateLabel || null,
          taxRatePercent !== undefined ? taxRatePercent : null,
          stock !== undefined ? stock : null,
          minStockAlert !== undefined ? minStockAlert : null,
          targetId,
          activeBiz,
          photoUrl
        ]
      );
      const updated = updateRes.rows[0];
      return reply.send({
        success: true,
        message: 'Item updated successfully.',
        item: {
          id: updated.id,
          name: updated.name,
          sku: updated.sku,
          barcode: updated.barcode,
          sellingPrice: parseFloat(updated.selling_price || 0),
          purchasePrice: parseFloat(updated.purchase_price || 0),
          stock: updated.stock,
          unit: updated.unit,
          category: updated.category,
          photoPath: updated.photo_url || '',
          itemNumber: updated.item_number,
          itemCode: updated.item_code,
          createdAt: updated.created_at
        }
      });
    }

    const numRes = await pool.query(
      `SELECT COALESCE(MAX(item_number), 1000) + 1 AS next_num FROM items WHERE business_id = $1`,
      [activeBiz]
    );
    const assignedNum = parseInt(body.itemNumber || body.item_number || numRes.rows[0].next_num, 10);
    const assignedCode = body.itemCode || body.item_code || `ITM-${assignedNum}`;

    const res = await pool.query(
      `INSERT INTO items (
        id, business_id, name, sku, barcode, unit, category, hsn_sac, location,
        purchase_price, selling_price, sale_price_tax_mode, purchase_price_tax_mode,
        discount_on_sale_price, discount_type, tax_rate_label, tax_rate_percent,
        stock, min_stock_alert, item_number, item_code, photo_url
      ) VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
      RETURNING *`,
      [
        explicitId,
        activeBiz,
        name,
        sku || '',
        barcode || '',
        unit || 'Pcs',
        category || 'General',
        hsnSac || '',
        location || '',
        purchasePrice || 0,
        sellingPrice || 0,
        salePriceTaxMode || 'withoutTax',
        purchasePriceTaxMode || 'withoutTax',
        discountOnSalePrice || 0,
        discountType || 'percentage',
        taxRateLabel || 'None',
        taxRatePercent || 0,
        stock || 0,
        minStockAlert || 5,
        assignedNum,
        assignedCode,
        photoUrl
      ]
    );

    const i = res.rows[0];

    return reply.status(201).send({
      success: true,
      message: 'Item created successfully',
      item: {
        id: i.id,
        businessId: i.business_id,
        name: i.name,
        sku: i.sku,
        barcode: i.barcode,
        unit: i.unit,
        category: i.category,
        purchasePrice: parseFloat(i.purchase_price),
        sellingPrice: parseFloat(i.selling_price),
        stock: parseInt(i.stock, 10),
        photoPath: i.photo_url || '',
        itemNumber: i.item_number,
        itemCode: i.item_code,
        createdAt: i.created_at
      }
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to create item.' });
  }
}

const ITEM_SPECS: FieldSpec[] = [
  { col: 'name', keys: ['name'], label: 'Item name', kind: 'text', max: 200, required: true },
  { col: 'sku', keys: ['sku'], label: 'SKU', kind: 'text', max: 100, allowEmpty: true },
  { col: 'barcode', keys: ['barcode'], label: 'Barcode', kind: 'text', max: 100, allowEmpty: true },
  { col: 'barcode_mode', keys: ['barcodeMode', 'barcode_mode'], label: 'Barcode mode', kind: 'text', max: 20 },
  { col: 'unit', keys: ['unit'], label: 'Unit', kind: 'text', max: 20 },
  { col: 'category', keys: ['category'], label: 'Category', kind: 'text', max: 100 },
  { col: 'hsn_sac', keys: ['hsnSac', 'hsn_sac'], label: 'HSN/SAC', kind: 'text', max: 20, allowEmpty: true },
  { col: 'location', keys: ['location'], label: 'Location', kind: 'text', max: 100, allowEmpty: true },
  { col: 'photo_url', keys: ['photoPath', 'photoUrl', 'photo_url'], label: 'Photo', kind: 'text', trim: false, allowEmpty: true },
  { col: 'purchase_price', keys: ['purchasePrice', 'purchase_price'], label: 'Purchase price', kind: 'num', min: 0 },
  { col: 'selling_price', keys: ['sellingPrice', 'selling_price'], label: 'Selling price', kind: 'num', min: 0 },
  { col: 'sale_price_tax_mode', keys: ['salePriceTaxMode', 'sale_price_tax_mode'], label: 'Sale price tax mode', kind: 'text', max: 20 },
  { col: 'purchase_price_tax_mode', keys: ['purchasePriceTaxMode', 'purchase_price_tax_mode'], label: 'Purchase price tax mode', kind: 'text', max: 20 },
  { col: 'discount_on_sale_price', keys: ['discountOnSalePrice', 'discount_on_sale_price'], label: 'Discount', kind: 'num', min: 0 },
  { col: 'discount_type', keys: ['discountType', 'discount_type'], label: 'Discount type', kind: 'text', max: 20 },
  { col: 'tax_rate_label', keys: ['taxRateLabel', 'tax_rate_label'], label: 'Tax rate', kind: 'text', max: 50 },
  { col: 'tax_rate_percent', keys: ['taxRatePercent', 'tax_rate_percent'], label: 'Tax rate %', kind: 'num', min: 0 },
  { col: 'stock', keys: ['stock', 'current_stock'], label: 'Stock', kind: 'int' },
  { col: 'min_stock_alert', keys: ['minStockAlert', 'min_stock_alert'], label: 'Low-stock alert', kind: 'int', min: 0 }
];

function itemOut(i: any) {
  return {
    ...i, // raw columns kept for existing clients
    id: i.id,
    businessId: i.business_id,
    name: i.name,
    sku: i.sku || '',
    barcode: i.barcode || '',
    barcodeMode: i.barcode_mode || 'same',
    unit: i.unit || 'Pcs',
    category: i.category || 'General',
    hsnSac: i.hsn_sac || '',
    location: i.location || '',
    photoPath: i.photo_url || '',
    purchasePrice: parseFloat(i.purchase_price || 0),
    sellingPrice: parseFloat(i.selling_price || 0),
    salePriceTaxMode: i.sale_price_tax_mode || 'withoutTax',
    purchasePriceTaxMode: i.purchase_price_tax_mode || 'withoutTax',
    discountOnSalePrice: parseFloat(i.discount_on_sale_price || 0),
    discountType: i.discount_type || 'percentage',
    taxRateLabel: i.tax_rate_label || 'None',
    taxRatePercent: parseFloat(i.tax_rate_percent || 0),
    stock: parseInt(i.stock || 0, 10),
    minStockAlert: parseInt(i.min_stock_alert || 5, 10),
    itemNumber: i.item_number,
    itemCode: i.item_code || (i.item_number ? `ITM-${i.item_number}` : null),
    createdAt: i.created_at
  };
}

export async function updateItemHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    const targetId = toDeterministicUuid(id);
    const body = (req.body as any) || {};
    const businessId = bizIdOf(req);
    if (!businessId) {
      return reply.status(400).send({ success: false, message: 'Business ID is required.' });
    }
    const pool = getDbPool();
    const cols = await tableCols(pool, 'items');

    // Legacy compatibility: older clients sent only `sku` and expected the barcode to follow it.
    const input = { ...body };
    if (input.barcode === undefined && input.sku !== undefined && input.sku !== null && input.sku !== '') input.barcode = input.sku;
    const photo = photoInputFrom(input);
    if (photo.error) {
      return reply.status(400).send({ success: false, message: photo.error });
    }
    if (photo.provided) input.photoPath = photo.value || '';
    let previousPhoto = '';
    if (photo.provided) {
      const current = await pool.query('SELECT photo_url FROM items WHERE id = $1 AND business_id = $2 LIMIT 1', [targetId, businessId]);
      previousPhoto = current.rows[0]?.photo_url || '';
    }

    const built = buildUpdate(cols, ITEM_SPECS, input);
    if (built.error) {
      return reply.status(400).send({ success: false, message: built.error });
    }
    const sets = [...built.sets, ...touchSets(cols)];
    if (sets.length === 0) {
      return reply.status(400).send({ success: false, message: 'No editable fields were provided.' });
    }
    const n = built.values.length;
    const res = await pool.query(
      `UPDATE items SET ${sets.join(', ')} WHERE id = $${n + 1} AND business_id = $${n + 2} RETURNING *`,
      [...built.values, targetId, businessId]
    );

    if (res.rows.length === 0) {
      return reply.status(404).send({ success: false, message: 'Item not found' });
    }

    const nextPhoto = res.rows[0].photo_url || '';
    if (photo.provided && previousPhoto && previousPhoto !== nextPhoto) {
      await removeLocalPhotoFile(previousPhoto);
    }

    return reply.send({ success: true, message: 'Item updated successfully', item: itemOut(res.rows[0]) });
  } catch (error: any) {
    console.error('Update Item Error:', error);
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to update item.' });
  }
}

export async function uploadItemPhotoHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    const targetId = toDeterministicUuid(id);
    const businessId = bizIdOf(req);
    if (!businessId) {
      return reply.status(400).send({ success: false, message: 'Business ID is required.' });
    }

    const file = await (req as any).file();
    if (!file) {
      return reply.status(400).send({ success: false, message: 'Choose a JPEG, PNG or WebP image to upload.' });
    }
    const mimeType = String(file.mimetype || '').toLowerCase();
    if (!ACCEPTED_IMAGE_TYPES.has(mimeType)) {
      file.file?.resume?.();
      return reply.status(415).send({ success: false, message: 'Only JPEG, PNG and WebP images are accepted.' });
    }

    let input: Buffer;
    try {
      input = await file.toBuffer();
    } catch {
      return reply.status(413).send({ success: false, message: 'The image is too large. Maximum size is 5 MB.' });
    }
    if (file.file?.truncated || input.length > MAX_ITEM_PHOTO_BYTES) {
      return reply.status(413).send({ success: false, message: 'The image is too large. Maximum size is 5 MB.' });
    }
    if (!input.length) {
      return reply.status(400).send({ success: false, message: 'The uploaded image is empty.' });
    }

    const pool = getDbPool();
    const existing = await pool.query(
      'SELECT id, business_id, photo_url FROM items WHERE id = $1 AND business_id = $2 LIMIT 1',
      [targetId, businessId]
    );
    if (existing.rows.length === 0) {
      return reply.status(404).send({ success: false, message: 'Item not found.' });
    }

    let optimized: Buffer;
    try {
      optimized = await sharp(input, { limitInputPixels: 25_000_000 })
        .rotate()
        .resize(ITEM_PHOTO_SIZE, ITEM_PHOTO_SIZE, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 84 })
        .toBuffer();
    } catch {
      return reply.status(415).send({ success: false, message: 'The uploaded file is not a valid image.' });
    }

    const storageBusinessId = String(existing.rows[0].business_id);
    const fileName = `${targetId}-${randomUUID()}.webp`;
    const directory = join(config.uploadDir, 'items', storageBusinessId);
    const absolutePath = join(directory, fileName);
    const photoUrl = `/uploads/items/${storageBusinessId}/${fileName}`;
    await mkdir(directory, { recursive: true });
    await writeFile(absolutePath, optimized);

    let updated;
    try {
      updated = await pool.query(
        'UPDATE items SET photo_url = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND business_id = $3 RETURNING *',
        [photoUrl, targetId, businessId]
      );
    } catch (error) {
      await unlink(absolutePath).catch(() => {});
      throw error;
    }
    if (updated.rows.length === 0) {
      await unlink(absolutePath).catch(() => {});
      return reply.status(404).send({ success: false, message: 'Item not found.' });
    }

    await removeLocalPhotoFile(existing.rows[0].photo_url || '');
    return reply.send({
      success: true,
      message: 'Item photo uploaded successfully.',
      photoPath: photoUrl,
      item: itemOut(updated.rows[0])
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to upload item photo.' });
  }
}

export async function deleteItemHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    const targetId = toDeterministicUuid(id);
    const businessId = bizIdOf(req);
    if (!businessId) {
      return reply.status(400).send({ success: false, message: 'Business ID is required.' });
    }
    const pool = getDbPool();

    const existing = await pool.query('SELECT photo_url FROM items WHERE id = $1 AND business_id = $2 LIMIT 1', [targetId, businessId]);
    if (existing.rows.length === 0) {
      return reply.status(404).send({ success: false, message: 'Item not found' });
    }
    await pool.query(`DELETE FROM items WHERE id = $1 AND business_id = $2`, [targetId, businessId]);
    await removeLocalPhotoFile(existing.rows[0].photo_url || '');
    return reply.send({ success: true, message: 'Item deleted successfully' });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to delete item.' });
  }
}
