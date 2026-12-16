// Polyfill for Node.js 21 compatibility (ES2025 Iterator)
if (typeof globalThis.Iterator === 'undefined') {
  globalThis.Iterator = function Iterator() {};
  globalThis.Iterator.prototype = Object.create(Object.prototype);
  globalThis.Iterator.prototype.map = function(fn) { return Array.from(this).map(fn); };
  globalThis.Iterator.prototype.filter = function(fn) { return Array.from(this).filter(fn); };
  globalThis.Iterator.prototype.take = function(n) { return Array.from(this).slice(0, n); };
  globalThis.Iterator.prototype.drop = function(n) { return Array.from(this).slice(n); };
  globalThis.Iterator.prototype.flatMap = function(fn) { return Array.from(this).flatMap(fn); };
  globalThis.Iterator.prototype.reduce = function(fn, init) { return Array.from(this).reduce(fn, init); };
  globalThis.Iterator.prototype.toArray = function() { return Array.from(this); };
  globalThis.Iterator.prototype.forEach = function(fn) { Array.from(this).forEach(fn); };
  globalThis.Iterator.prototype.some = function(fn) { return Array.from(this).some(fn); };
  globalThis.Iterator.prototype.every = function(fn) { return Array.from(this).every(fn); };
  globalThis.Iterator.prototype.find = function(fn) { return Array.from(this).find(fn); };
  globalThis.Iterator.from = function(iterable) { return iterable; };
}

import 'dotenv/config';

import app from './server/app.js';
import { connectDB } from './server/config/db.js';
import { seedInitialData } from './server/services/seedService.js';

const PORT = process.env.PORT || 5000;

async function bootstrap() {
  await connectDB();
  await seedInitialData();

  app.listen(PORT, () => {
    console.log(`✅ Server running on PORT ${PORT}`);
    console.log('✅ Database Connected Successfully');
  });
}

bootstrap().catch((err) => {
  console.error('[Server Bootstrap Failed]', err);
  process.exit(1);
});

