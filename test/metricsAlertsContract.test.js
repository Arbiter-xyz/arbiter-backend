'use strict';

// Contract test: every arbiter_* metric referenced by the Prometheus alert
// rules in ops/observability/prometheus/alerts.yml must be registered in
// src/metrics.js. `promtool test rules` cannot catch a rename because its
// input series are hand-written in alerts.test.yml, so a rule can silently
// go dead against a name nothing exports. This test closes that gap.

const fs = require('fs');
const path = require('path');
const { registry } = require('../src/metrics');

const ALERTS_PATH = path.join(
  __dirname,
  '..',
  'ops',
  'observability',
  'prometheus',
  'alerts.yml'
);

const HISTOGRAM_SUFFIXES = ['_bucket', '_sum', '_count'];

function stripHistogramSuffix(name) {
  for (const suffix of HISTOGRAM_SUFFIXES) {
    if (name.endsWith(suffix)) {
      return name.slice(0, -suffix.length);
    }
  }
  return name;
}

describe('metrics/alerts contract', () => {
  const alertsText = fs.readFileSync(ALERTS_PATH, 'utf8');

  const referenced = new Set();
  const matches = alertsText.match(/arbiter_[a-z0-9_]+/g) || [];
  for (const raw of matches) {
    referenced.add(stripHistogramSuffix(raw));
  }

  const registered = new Set(
    registry.getMetricsAsJSON().map((metric) => metric.name)
  );

  it('references at least one arbiter_* metric', () => {
    expect(referenced.size).toBeGreaterThan(0);
  });

  it('only references metrics registered in src/metrics.js', () => {
    const missing = [...referenced]
      .filter((name) => !registered.has(name))
      .sort();

    expect(missing).toEqual([]);
  });
});
