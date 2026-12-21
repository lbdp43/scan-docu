const test = require('node:test');
const assert = require('node:assert');
const { extractAmount, extractDate } = require('../src/services/ocr')._test;

test('extractAmount: ligne "total HT TVA TTC" -> pas le HT', () => {
  const text = [
    'CAFE DU PORT',
    '2 CAFE DOUBLE        3.40    6.80',
    '1 PLAT DU JOUR       9.90    9.90',
    '16.70',
    'tva 10.00      15.18   1.52   16.70',
    'total          15.18   1.52   16.70',
  ].join('\n');
  assert.strictEqual(extractAmount(text), 16.7);
});

test('extractAmount: tableau de TVA mal lu ne remplace pas le total', () => {
  const text = [
    'JUSTIFICATIF                 19.60',
    'HT     TVA    TTC',
    'B TVA 20.00      3.75   0.75   4.50',
    'C TVA 10.00     13.73   1.37  45.10',
    '47.48    2.12',
  ].join('\n');
  assert.strictEqual(extractAmount(text), 19.6);
});

test('extractAmount: un mot-clé ne saute pas plusieurs lignes', () => {
  assert.strictEqual(extractAmount('HT     TVA    TTC\n\n47.48    2.12\nJUSTIFICATIF   19.60'), 19.6);
});

test('extractAmount: montant sur la ligne suivant le mot-clé', () => {
  assert.strictEqual(extractAmount('MONTANT REEL\n    39.38EUR\nDEBIT'), 39.38);
});

test('extractAmount: à priorité égale, le montant répété gagne', () => {
  const text = 'TOTAL 18,90\nCARTE 21,00\nCB 18,90';
  assert.strictEqual(extractAmount(text), 18.9);
});

test('extractAmount: aucun montant -> null', () => {
  assert.strictEqual(extractAmount('TABLE N\nCOUVERTS'), null);
});

test('extractDate: date collée à l\'heure', () => {
  assert.strictEqual(extractDate('Vente 19/11/202613:52:39'), '2026-11-19');
});

test('extractDate: ignore une date invalide pour prendre la suivante', () => {
  assert.strictEqual(extractDate('08/12/2610:07:08\nN° 1020\n08/12/2026 10:07:14'), '2026-12-08');
});

test('extractDate: format court JJ-MM-AA', () => {
  assert.strictEqual(extractDate('LE 11-12-26 A 12-30-04'), '2026-12-11');
});

test('extractDate: mois en toutes lettres', () => {
  assert.strictEqual(extractDate('le 21 février 2026'), '2026-02-21');
});
