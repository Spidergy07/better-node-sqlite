'use strict';
// Overhead of this package over raw node:sqlite. Usage: node bench/overhead.js
const { DatabaseSync } = require('node:sqlite');
const Database = require('..');

function time(label, fn) {
  fn(); // warm up
  const t = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - t) / 1e6;
}

function setup(db) {
  db.exec('create table t (id integer primary key, name text, score real, data blob)');
  const ins = db.prepare('insert into t (name, score, data) values (?, ?, ?)');
  db.exec('begin');
  for (let i = 0; i < 10000; i++) ins.run('name' + i, i / 3, Buffer.alloc(16, i));
  db.exec('commit');
}

const raw = new DatabaseSync(':memory:');
const ours = new Database(':memory:');
setup(raw);
setup(ours);

const cases = {
  'get by id x 100k': (db) => { const s = db.prepare('select * from t where id = ?'); return () => { for (let i = 0; i < 100000; i++) s.get((i % 10000) + 1); }; },
  'all 10k rows x 20': (db) => { const s = db.prepare('select * from t'); return () => { for (let i = 0; i < 20; i++) s.all(); }; },
  'iterate 10k rows x 20': (db) => { const s = db.prepare('select * from t'); return () => { for (let i = 0; i < 20; i++) for (const r of s.iterate()) void r; }; },
  'insert x 100k (one txn)': (db) => { db.exec('create table if not exists w (a, b)'); const s = db.prepare('insert into w values (?, ?)'); return () => { db.exec('begin'); for (let i = 0; i < 100000; i++) s.run(i, 'x'); db.exec('commit'); }; },
};

console.log('case'.padEnd(26), 'node:sqlite ms', 'this pkg ms', 'overhead');
for (const [name, make] of Object.entries(cases)) {
  const a = time(name, make(raw));
  const b = time(name, make(ours));
  console.log(name.padEnd(26), a.toFixed(0).padStart(14), b.toFixed(0).padStart(11), ((b / a - 1) * 100).toFixed(0).padStart(7) + '%');
}
