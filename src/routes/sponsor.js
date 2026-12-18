import { Router } from 'express';
import {
  buildSponsoredOnboardTx,
  finalizeSponsoredOnboardTx,
  feeBumpSubmitPayment,
  feeBumpStake,
  feeBumpWithdraw,
  feeBumpClaim,
  feeBumpRefund,
  SponsorValidationError,
} from '../sponsor.js';
import { getPendingQuestion } from '../pendingQuestions.js';
import { getEarnings } from '../earnings.js';

/**
 * Every route here costs the platform a real fee-bump (or sponsored-reserve)
 * transaction, so all six share one rate-limit bucket and one error
 * convention: relay refusals are deliberately 400.
 */
export function createSponsorRouter({ rateLimited, byIp }) {
  const router = Router();

  router.post('/sponsor/onboard', rateLimited('sponsor', byIp), async (req, res) => {
    try {
      const { workerAddress } = req.body || {};
      const xdr = await buildSponsoredOnboardTx(workerAddress);
      res.json({ xdr });
    } catch (err) {
      if (err instanceof SponsorValidationError) {
        return res.status(400).json({ error: err.message });
      }
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/sponsor/onboard/finalize', rateLimited('sponsor', byIp), async (req, res) => {
    try {
      const { signedXdr } = req.body || {};
      const result = await finalizeSponsoredOnboardTx(signedXdr);
      res.json(result);
    } catch (err) {
      // Deliberately 400: relay refusal is a caller-side problem.
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/sponsor/pay', rateLimited('sponsor', byIp), async (req, res) => {
    try {
      const { signedXdr, payerAddress, questionId, amountStroops } = req.body || {};
      const result = await feeBumpSubmitPayment(signedXdr, payerAddress, questionId, amountStroops);
      res.json(result);
    } catch (err) {
      // Deliberately 400: relay refusal is a caller-side problem.
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/sponsor/stake', rateLimited('sponsor', byIp), async (req, res) => {
    try {
      const { signedXdr, workerAddress, amountStroops } = req.body || {};
      const result = await feeBumpStake(signedXdr, workerAddress, amountStroops);
      res.json(result);
    } catch (err) {
      // Deliberately 400: relay refusal is a caller-side problem.
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/sponsor/withdraw', rateLimited('sponsor', byIp), async (req, res) => {
    try {
      const { signedXdr, workerAddress, amountStroops } = req.body || {};
      const result = await feeBumpWithdraw(signedXdr, workerAddress, amountStroops);
      res.json(result);
    } catch (err) {
      // Deliberately 400: relay refusal is a caller-side problem.
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/sponsor/claim', rateLimited('sponsor', byIp), async (req, res) => {
    try {
      const { signedXdr, workerAddress, questionId } = req.body || {};
      const result = await feeBumpClaim(signedXdr, workerAddress, questionId);
      res.json(result);
    } catch (err) {
      // Deliberately 400: relay refusal is a caller-side problem.
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/sponsor/refund', rateLimited('sponsor', byIp), async (req, res) => {
    try {
      const { signedXdr, payerAddress, questionId } = req.body || {};
      const result = await feeBumpRefund(signedXdr, payerAddress, questionId);
      res.json(result);
    } catch (err) {
      // Deliberately 400: relay refusal is a caller-side problem.
      res.status(400).json({ error: err.message });
    }
  });

  return router;
}
