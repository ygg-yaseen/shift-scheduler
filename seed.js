// Adds a demo team with sample employees. Usage: npm run seed
import { db } from './db.js';

const name = process.argv[2] || 'Support';
if (db.prepare('SELECT 1 FROM teams WHERE name = ?').get(name)) {
  console.log(`Team "${name}" already exists; nothing to do.`);
  process.exit(0);
}
const teamId = db.prepare('INSERT INTO teams (name) VALUES (?)').run(name).lastInsertRowid;
const people = [
  ['Aisha', 0], ['Omar', 0], ['Priya', 0],
  ['Daniel', 1], ['Fatima', 1], ['Rahul', 2],
  ['Sara', 2], ['Karim', 3], ['Lina', 3],
];
const ins = db.prepare('INSERT INTO employees (team_id, name, priority) VALUES (?, ?, ?)');
for (const [n, p] of people) ins.run(teamId, n, p);
console.log(`Created team "${name}" with ${people.length} employees.`);
