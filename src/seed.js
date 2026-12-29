import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { SEED_CATEGORIES } from '../../client/src/admin/seedData.js';

async function seedCategories() {
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB || 'hangify';
  const collectionName = process.env.MONGODB_COLLECTION || 'hangify';

  if (!uri) {
    throw new Error('MONGODB_URI is missing in server/.env');
  }

  const client = new MongoClient(uri);
  await client.connect();
  const col = client.db(dbName).collection(collectionName);

  const ops = SEED_CATEGORIES.map((cat) => ({
    replaceOne: {
      filter: { _id: `categories:${cat.id}` },
      replacement: {
        _id: `categories:${cat.id}`,
        entity: 'categories',
        payload: cat,
        updatedAt: new Date().toISOString(),
      },
      upsert: true,
    },
  }));

  const result = await col.bulkWrite(ops, { ordered: false });
  const total = await col.countDocuments({ entity: 'categories' });
  console.log(
    `Seeded ${SEED_CATEGORIES.length} categories into ${dbName}.${collectionName} ` +
      `(inserted: ${result.upsertedCount}, updated: ${result.modifiedCount}, total in DB: ${total})`
  );

  await client.close();
}

seedCategories().catch((err) => {
  console.error('Seed failed:', err.message);
  process.exit(1);
});
