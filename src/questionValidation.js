import { config } from './config.js';

/**
 * Validates a caller-supplied question body (issue #562). Shared by every
 * route that creates a question (POST /oracle/sandbox and each payment branch
 * of POST /oracle) so the rule and its error messages live in one place.
 *
 * Returns an error string suitable for a 400 response, or null when the
 * question is a non-empty string no longer than `maxLength`.
 */
export function validateQuestion(question, maxLength = config.maxQuestionLength) {
  if (!question || typeof question !== 'string') {
    return 'body.question (string) is required';
  }
  // Reject strings that are blank after stripping whitespace and zero-width
  // Unicode characters (U+200B–U+200D, U+FEFF) so callers cannot charge a
  // payer for a question with no visible content (issue #738).
  if (question.replace(/[\s\u200B-\u200D\uFEFF]/g, '') === '') {
    return 'body.question must not be blank or whitespace-only';
  }
  if (question.length > maxLength) {
    return `body.question must be at most ${maxLength} characters`;
  }
  return null;
}
