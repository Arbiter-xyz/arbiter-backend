'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const taxReport = require('../src/taxReport');

const { roundCents, computeReportingThresholdCents } = taxReport;

test('roundCents rounds to the nearest cent', () => {
  assert.equal(roundCents(1.005), 1.01);
  assert.equal(roundCents(1.004), 1.0);
  assert.equal(roundCents(0), 0);
  assert.equal(roundCents(-1.005), -1.01);
});

test('computeReportingThresholdCents converts USD threshold to cents', () => {
  assert.equal(computeReportingThresholdCents(600), 60000);
  assert.equal(computeReportingThresholdCents(0), 0);
  assert.equal(computeReportingThresholdCents(12.34), 1234);
});

test('smoke: taxReport does not crash when reading config.tax', () => {
  assert.doesNotThrow(() => taxReport.generateTaxReport([]));
});
