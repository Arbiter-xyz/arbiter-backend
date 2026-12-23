import { config } from './config.js';

/**
 * True when the string has no visible content: only whitespace and
 * zero-width characters (ZWSP..ZWJ, BOM). A lone "\u200b" or "\n\t"
 * passes a naive truthiness/trim check but is blank to a human (#738).
 */
export function isBlank(s) {
  return s.replace(/[\s\u200B-\u200D\uFEFF]/g, '') === '';
}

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
  if (isBlank(question)) {
    return 'body.question must not be blank';
  }
  if (question.length > maxLength) {
    return `body.question must be at most ${maxLength} characters`;
  }
  return null;
}

/**
 * Content rules for an /app/answer payload's `answer` field (#738). The
 * route keeps its own combined presence check (its message names all three
 * fields); this covers blank and over-length once `answer` is a string.
 *
 * Returns an error string suitable for a 400 response, or null.
 */
export function validateAnswer(answer, maxLength = config.maxAnswerLength) {
  if (isBlank(answer)) {
    return 'answer must not be blank';
  }
  if (answer.length > maxLength) {
    return `answer must be at most ${maxLength} characters`;
  }
  return null;
}
