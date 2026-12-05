'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('..');

const db = () => new Database(':memory:');

test('binds params the way better-sqlite3 does (nodejs/node#67353 table)', () => {
  const d = db();
  const two = d.prepare('select ? as a, ? as b');
  const three = d.prepare('select ? as a, ? as b, ? as c');
  const mixed = d.prepare('select :x as x, ? as a');
  const mixed2 = d.prepare('select :x as x, ? as a, ? as b');

  assert.deepEqual(two.all(1, 2), [{ a: 1, b: 2 }]);
  assert.deepEqual(two.all([1, 2]), [{ a: 1, b: 2 }]);
  assert.deepEqual(three.all([1, 2], 3), [{ a: 1, b: 2, c: 3 }]);
  assert.deepEqual(three.all(1, [2, 3]), [{ a: 1, b: 2, c: 3 }]);
  assert.deepEqual(three.all([1], [2, 3]), [{ a: 1, b: 2, c: 3 }]);
  assert.deepEqual(mixed.all({ x: 1 }, 2), [{ x: 1, a: 2 }]);
  assert.deepEqual(mixed.all(2, { x: 1 }), [{ x: 1, a: 2 }]);
  assert.deepEqual(mixed2.all([2, 3], { x: 1 }), [{ x: 1, a: 2, b: 3 }]);
  assert.deepEqual(mixed2.all({ x: 1 }, [2, 3]), [{ x: 1, a: 2, b: 3 }]);
  assert.throws(() => mixed.all({ x: 1 }, { x: 2 }), TypeError);
});

test('rows are plain objects, pluck and raw work', () => {
  const d = db();
  const s = d.prepare('select 1 as a, 2 as b');
  assert.equal(Object.getPrototypeOf(s.get()), Object.prototype);
  assert.equal(s.pluck().get(), 1);
  assert.deepEqual(s.raw().all(), [[1, 2]]);
  assert.deepEqual(s.raw(false).get(), { a: 1, b: 2 });
  assert.equal(d.prepare('select 1 where 0').get(), undefined);
});

test('run returns changes and lastInsertRowid; reader guards get/all', () => {
  const d = db();
  d.exec('create table t (x)');
  const ins = d.prepare('insert into t values (?)');
  assert.equal(ins.reader, false);
  assert.deepEqual(ins.run(5), { changes: 1, lastInsertRowid: 1 });
  assert.throws(() => ins.all(6), /does not return data/);
  assert.equal(d.prepare('insert into t values (?) returning x').reader, true);
});

test('transactions commit, roll back, and nest with savepoints', () => {
  const d = db();
  d.exec('create table t (x)');
  const ins = d.prepare('insert into t values (?)');
  const count = () => d.prepare('select count(*) from t').pluck().get();

  const inner = d.transaction((v) => {
    ins.run(v);
    if (v < 0) throw new Error('boom');
  });
  const outer = d.transaction(() => {
    ins.run(1);
    try { inner(-1); } catch {}
    inner(2);
  });

  outer();
  assert.equal(count(), 2);
  assert.throws(() => d.transaction(() => { ins.run(3); throw new Error('x'); })());
  assert.equal(count(), 2);
  assert.equal(d.inTransaction, false);
  assert.equal(typeof outer.immediate, 'function');
});

test('pragma, bind, user functions, safeIntegers', () => {
  const d = db();
  assert.equal(d.pragma('user_version', { simple: true }), 0);
  assert.deepEqual(d.pragma('user_version = 7'), []);
  assert.deepEqual(d.pragma('user_version'), [{ user_version: 7 }]);

  const s = d.prepare('select ? as a').bind(9);
  assert.equal(s.pluck().get(), 9);
  assert.throws(() => s.get(1), TypeError);

  d.function('twice', (x) => x * 2);
  assert.equal(d.prepare('select twice(21)').pluck().get(), 42);
  assert.equal(d.prepare('select 1').pluck().safeIntegers().get(), 1n);
});

test('SQLite errors become SqliteError with better-sqlite3 code names', () => {
  const d = db();
  d.exec('create table p (id integer primary key); create table c (x unique not null, p references p(id))');
  const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof Database.SqliteError); return e.code; } };

  assert.equal(code(() => d.exec('insert into c values (1, null); insert into c values (1, null)')), 'SQLITE_CONSTRAINT_UNIQUE');
  assert.equal(code(() => d.prepare('insert into c values (?, null)').run(null)), 'SQLITE_CONSTRAINT_NOTNULL');
  assert.equal(code(() => d.prepare('insert into c values (2, 99)').run()), 'SQLITE_CONSTRAINT_FOREIGNKEY');
  assert.equal(code(() => d.exec('insert into p values (1); insert into p values (1)')), 'SQLITE_CONSTRAINT_PRIMARYKEY');
  assert.equal(code(() => d.prepare('selec 1')), 'SQLITE_ERROR');
  assert.throws(() => new Database('/nonexistent/dir/x.db'), TypeError);
  assert.equal(code(() => new Database('/nonexistent.db', { fileMustExist: true })), 'SQLITE_CANTOPEN');

  // An error thrown inside a user function reaches the caller as is.
  const mine = new Error('mine');
  d.function('fail', () => { throw mine; });
  assert.throws(() => d.prepare('select fail()').get(), (e) => e === mine);
});

test('breaking out of iterate() releases the statement', () => {
  const d = db();
  d.exec('create table t (x); insert into t values (1), (2), (3)');
  for (const r of d.prepare('select x from t').iterate()) if (r.x === 1) break;
  d.exec('drop table t'); // fails with SQLITE_LOCKED if the read cursor were still open
});

test('numbered parameters count by highest index', () => {
  assert.deepEqual(db().prepare('select ?1 as a, ?1 as b, ?2 as c').get(5, 6), { a: 5, b: 5, c: 6 });
});

test('prepared statements see renamed columns', () => {
  const d = db();
  d.exec('create table t (a, b); insert into t values (1, 2)');
  const s = d.prepare('select * from t');
  assert.deepEqual(s.get(), { a: 1, b: 2 });
  d.exec('alter table t rename column b to c');
  assert.deepEqual(s.get(), { a: 1, c: 2 });
  d.prepare('alter table t rename column c to e').run();
  assert.deepEqual(s.get(), { a: 1, e: 2 });
});
