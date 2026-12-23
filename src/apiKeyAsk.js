/** #730: the API-key branch of POST /oracle. askMetered() and
 * settleReservation() must be split: once the question is charged and
 * dispatched, a settlement error cannot be treated as a charge failure
 * (which would refund and tell the client to retry, charging it twice).
 * Injected dependencies keep the money-path failure split testable. */
export async function submitApiKeyQuestion({
  askMetered,
  settleReservation,
  log,
  accountId,
  maxStroops,
  questionId,
  question,
  tier,
  category,
  consensusRule,
  fiatPoolAddress,
}) {
  let result;
  try {
    result = await askMetered(fiatPoolAddress, question, tier, category, {
      ownerAccountId: accountId,
      consensusRule,
      questionId,
    });
  } catch (err) {
    await settleReservation(accountId, maxStroops, 0, questionId);
    log.error({ err, apiKeyAccountId: accountId }, 'fiat-pool charge failed — platform pooled balance may be low');
    return { status: 503, body: { error: 'temporarily unable to process — try again shortly' } };
  }

  try {
    await settleReservation(accountId, maxStroops, Number(result.amountStroops), questionId);
  } catch (err) {
    log.error(
      { err, apiKeyAccountId: accountId, questionId },
      'reservation settlement failed after charge — leaving the pending record for reconciliation',
    );
  }
  return { status: 202, body: { ...result, statusUrl: `/oracle/${result.jobId}` } };
}
