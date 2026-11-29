import assert from 'assert';
import { classifyBusType } from '../backend/routeClassifier.js';

const cases = [
  { route: 'V-335E', st: 'A/C', id: 73, expected: 'ac' },
  { route: 'KIA-14', st: 'AC', id: 73, expected: 'ac' },
  { route: '500-D', st: 'Ordinary', id: 0, expected: 'express' },
  { route: 'EXP-258C', st: 'Express', id: 0, expected: 'express' },
  { route: 'KBS-3F', st: 'Ordinary', id: 0, expected: 'express' },
  { route: 'G-4', st: 'Ordinary', id: 0, expected: 'express' },
  { route: 'MF-12', st: 'Ordinary', id: 0, expected: 'feeder' },
  { route: 'MF-39', st: 'Metro Feeder', id: 0, expected: 'feeder' },
  { route: '210-MF', st: 'Ordinary', id: 0, expected: 'standard' },
  { route: '210-MFG', st: 'Ordinary', id: 0, expected: 'standard' },
  { route: '401-K', st: 'Ordinary', id: 0, expected: 'standard' },
  { route: '365', st: 'Ordinary', id: 0, expected: 'standard' },
  { route: '300-E', st: 'Ordinary', id: 0, expected: 'standard' }
];

for (const c of cases) {
  const res = classifyBusType(c.st, c.route, 'KA01F0001', c.id);
  assert.strictEqual(res.typeCode, c.expected, `Route ${c.route} (st=${c.st}, id=${c.id}): expected ${c.expected}, got ${res.typeCode}`);
}

console.log(JSON.stringify({ tested: cases.length, pass: true }));
