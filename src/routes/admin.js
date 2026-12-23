import express from 'express';
import {
  listTransactions,
  listWorkers,
  listPayers,
  getTreasury,
  getFeeRevenue,
  listAnchorPayouts,
  listAnchorKyc,
  listReferralEarnings,
  getReadReplicaStatus,
} from '../admin.js';
import { listPaymentReversals } from '../paymentReversals.js';
import { runRecoverySweep, defaultRecoveryDeps } from '../disasterRecovery.js';

function adminPage(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
}

export function createAdminRouter({ requireAdmin, getReputation, store, config }) {
  const router = express.Router();

  router.get('/admin', requireAdmin, (req, res) => {
    res.type('html').send(adminPage('Arbiter Admin', '<p>Admin console</p>'));
  });

  router.get('/admin/transactions', requireAdmin, async (req, res) => {
    res.json(await listTransactions());
  });

  router.get('/admin/workers', requireAdmin, async (req, res) => {
    res.json(await listWorkers());
  });

  router.get('/admin/payers', requireAdmin, async (req, res) => {
    res.json(await listPayers());
  });

  router.get('/admin/treasury', requireAdmin, async (req, res) => {
    res.json(await getTreasury());
  });

  router.get('/admin/fee-revenue', requireAdmin, async (req, res) => {
    res.json(await getFeeRevenue());
  });

  router.get('/admin/anchor-payouts', requireAdmin, async (req, res) => {
    res.json(await listAnchorPayouts());
  });

  router.get('/admin/anchor-kyc', requireAdmin, async (req, res) => {
    res.json(await listAnchorKyc());
  });

  router.get('/admin/referral-earnings', requireAdmin, async (req, res) => {
    res.json(await listReferralEarnings());
  });

  router.get('/admin/read-replica', requireAdmin, async (req, res) => {
    res.json(await getReadReplicaStatus());
  });

  router.get('/admin/payment-reversals', requireAdmin, async (req, res) => {
    res.json(await listPaymentReversals());
  });

  router.get('/admin/reputation/:workerId', requireAdmin, async (req, res) => {
    res.json(await getReputation(req.params.workerId));
  });

  router.post('/admin/recovery/sweep', requireAdmin, async (req, res) => {
    const result = await runRecoverySweep(defaultRecoveryDeps({ store, config }));
    res.json(result);
  });

  return router;
}
