'use strict';
// ORMs written for better-sqlite3, given this package instead.
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('..');

// Drizzle's driver does require('better-sqlite3') itself; point that at this package, like an npm alias would.
require('node:module').registerHooks({
  resolve: (specifier, context, next) => next(specifier === 'better-sqlite3' ? require.resolve('..') : specifier, context),
});

test('Drizzle better-sqlite3 driver', async () => {
  const { drizzle } = require('drizzle-orm/better-sqlite3');
  const { sqliteTable, integer, text } = require('drizzle-orm/sqlite-core');
  const { eq } = require('drizzle-orm');
  const client = new Database(':memory:');
  client.exec('create table person (id integer primary key, name text)');
  const person = sqliteTable('person', { id: integer('id').primaryKey(), name: text('name') });
  const db = drizzle(client);
  db.insert(person).values([{ name: 'a' }, { name: 'b' }]).run();
  assert.deepEqual(db.select().from(person).where(eq(person.name, 'b')).all(), [{ id: 2, name: 'b' }]);
  db.transaction((tx) => { tx.insert(person).values({ name: 'c' }).run(); });
  assert.equal(db.select().from(person).all().length, 3);
});

test('Knex better-sqlite3 client', async () => {
  const Client = require('knex/lib/dialects/better-sqlite3');
  class NodeSqliteClient extends Client { _driver() { return Database; } }
  const knex = require('knex')({ client: NodeSqliteClient, connection: { filename: ':memory:' }, useNullAsDefault: true });
  await knex.schema.createTable('person', (t) => { t.increments('id'); t.string('name'); });
  await knex('person').insert([{ name: 'a' }, { name: 'b' }]);
  assert.deepEqual(await knex('person').where({ name: 'b' }).select('id', 'name'), [{ id: 2, name: 'b' }]);
  await knex.transaction(async (trx) => { await trx('person').insert({ name: 'c' }); });
  assert.equal((await knex('person').count({ n: '*' }))[0].n, 3);
  await knex.destroy();
});
