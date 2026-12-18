import { Router } from 'express';
import { isAddress } from 'ethers';
import { getAutoWithdrawSettings, setAutoWithdrawSettings, getAutoWithdrawHistory } from '../services/autoWithdraw.js';
import { getTaxReport, getTaxSummary, exportTaxReport, getTaxSettings } from '../services/taxReport.js';

export function requireWorkerSession(req, res, next) {
  const token =
    (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null) ||
    req.body?.workerAddress ||
    req.query?.workerAddress;

  if (!token || !isAddress(token)) {
    return res.status(400).json({ error: 'Invalid worker address' });
  }

  const sessionAddress = req.session?.workerAddress || req.session?.address;
  if (!sessionAddress || sessionAddress.toLowerCase() !== token.toLowerCase()) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  req.workerAddress = token;
  next();
}

export function sendDomainError(res, err) {
  const status = err.status || err.statusCode || 500;
  res.status(status).json({ error: err.message || 'Internal server error' });
}

export function createWorkerSettingsRouter({ rateLimited, byIp }) {
  const router = Router();

  router.get('/api/worker/auto-withdraw', rateLimited, byIp, requireWorkerSession, async (req, res) => {
    try {
      const settings = await getAutoWithdrawSettings(req.workerAddress);
      res.json(settings);
    } catch (err) {
      sendDomainError(res, err);
    }
  });

  router.put('/api/worker/auto-withdraw', rateLimited, byIp, requireWorkerSession, async (req, res) => {
    try {
      const settings = await setAutoWithdrawSettings(req.workerAddress, req.body);
      res.json(settings);
    } catch (err) {
      sendDomainError(res, err);
    }
  });

  router.post('/api/worker/auto-withdraw/enable', rateLimited, byIp, requireWorkerSession, async (req, res) => {
    try {
      const settings = await setAutoWithdrawSettings(req.workerAddress, { ...req.body, enabled: true });
      res.json(settings);
    } catch (err) {
      sendDomainError(res, err);
    }
  });

  router.post('/api/worker/auto-withdraw/disable', rateLimited, byIp, requireWorkerSession, async (req, res) => {
    try {
      const settings = await setAutoWithdrawSettings(req.workerAddress, { ...req.body, enabled: false });
      res.json(settings);
    } catch (err) {
      sendDomainError(res, err);
    }
  });

  router.get('/api/worker/auto-withdraw/history', rateLimited, byIp, requireWorkerSession, async (req, res) => {
    try {
      const history = await getAutoWithdrawHistory(req.workerAddress);
      res.json(history);
    } catch (err) {
      sendDomainError(res, err);
    }
  });

  router.get('/api/worker/tax/report', rateLimited, byIp, requireWorkerSession, async (req, res) => {
    try {
      const report = await getTaxReport(req.workerAddress, req.query);
      res.json(report);
    } catch (err) {
      sendDomainError(res, err);
    }
  });

  router.get('/api/worker/tax/summary', rateLimited, byIp, requireWorkerSession, async (req, res) => {
    try {
      const summary = await getTaxSummary(req.workerAddress, req.query);
      res.json(summary);
    } catch (err) {
      sendDomainError(res, err);
    }
  });

  router.get('/api/worker/tax/export', rateLimited, byIp, requireWorkerSession, async (req, res) => {
    try {
      const exported = await exportTaxReport(req.workerAddress, req.query);
      res.json(exported);
    } catch (err) {
      sendDomainError(res, err);
    }
  });

  router.get('/api/worker/tax/settings', rateLimited, byIp, requireWorkerSession, async (req, res) => {
    try {
      const settings = await getTaxSettings(req.workerAddress);
      res.json(settings);
    } catch (err) {
      sendDomainError(res, err);
    }
  });

  return router;
}
