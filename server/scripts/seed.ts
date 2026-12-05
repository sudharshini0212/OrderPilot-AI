import { initDatabase } from '../db/connection.ts';
import { seedDatabase } from '../db/seed.ts';

async function main() {
  const status = await initDatabase();
  const res = await seedDatabase(true);
  console.log('Storage mode:', status.mode);
  console.log('Seeded dataset:', res.counts);
  process.exit(0);
}

main().catch((err) => {
  console.error('Seed script failed:', err);
  process.exit(1);
});
