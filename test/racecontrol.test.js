import test from 'node:test';
import assert from 'node:assert/strict';
import { carsIn, parseInvestigation, parsePenalty, penaltiesOf } from '../public/racecontrol.js';

test('penalties', () => {
  assert.deepEqual(parsePenalty('FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR 44 (HAM) - CAUSING A COLLISION'),
    { car: '44', kind: 'time', secs: 5, reason: 'CAUSING A COLLISION', served: false, withdrawn: false });
  assert.equal(parsePenalty('FIA STEWARDS: DRIVE THROUGH PENALTY FOR CAR 1 (VER) - SPEEDING').kind, 'dt');
  assert.equal(parsePenalty('FIA STEWARDS: 10 SECOND STOP/GO PENALTY FOR CAR 1 (VER) - X').secs, 10);
  assert.equal(parsePenalty('FIA STEWARDS: 3 PLACE GRID PENALTY FOR CAR 1 (VER) - X').kind, 'grid');
  for (const t of ['CAR 44 (HAM) - NO FURTHER ACTION', 'SAFETY CAR DEPLOYED', '', null, 'PENALTY WILL BE INVESTIGATED AFTER THE RACE CAR 4']) assert.equal(parsePenalty(t), null);
});

test('served and withdrawn penalties close the one they belong to', () => {
  const ps = penaltiesOf([
    { Utc: 'a', Message: 'FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR 44 (HAM) - X' }, { Utc: 'b', Message: 'FIA STEWARDS: 10 SECOND TIME PENALTY FOR CAR 44 (HAM) - Y' },
    { Utc: 'c', Message: 'FIA STEWARDS: PENALTY SERVED - 10 SECOND TIME PENALTY FOR CAR 44 (HAM) - Y' }, { Utc: 'd' }, null,
  ]);
  assert.deepEqual(ps.map((p) => p.status), ['pending', 'served']);
});

test('investigations, and every car in them', () => {
  assert.deepEqual(parseInvestigation('TURN 1 INCIDENT INVOLVING CARS 4 (NOR), 81 (PIA) AND 1 (VER) NOTED - CAUSING A COLLISION'), { stage: 'noted', cars: ['4', '81', '1'] });
  assert.deepEqual(parseInvestigation('FIA STEWARDS: TURN 4 INCIDENT INVOLVING CAR 63 (RUS) UNDER INVESTIGATION - UNSAFE RELEASE'), { stage: 'open', cars: ['63'] });
  assert.equal(parseInvestigation('FIA STEWARDS: INCIDENT INVOLVING CARS 4 (NOR) AND 81 (PIA) WILL BE INVESTIGATED AFTER THE RACE').stage, 'later');
  assert.equal(parseInvestigation('FIA STEWARDS: TURN 4 INCIDENT INVOLVING CARS 4 (NOR) AND 81 (PIA) REVIEWED NO FURTHER INVESTIGATION').stage, 'closed');
  assert.equal(parseInvestigation('GREEN LIGHT - PIT EXIT OPEN'), null);
  assert.deepEqual(carsIn('RISK OF RAIN FOR F1 RACE IS 20%'), []);
});
