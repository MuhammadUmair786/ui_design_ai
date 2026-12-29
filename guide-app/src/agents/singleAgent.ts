import type { ProviderClient } from '../providers';
import { generateAndSanitize } from './generator';
import {
  singleAgentReviewUserPrompt,
  singleAgentUserPrompt,
} from './prompts';

/**
 * Single-agent generate: user brief → self-contained HTML.
 * The same model plans internally; output is HTML only.
 */
export async function runSingleAgentGenerate(
  client: ProviderClient,
  userPrompt: string,
  systemPrompt: string,
  maxTokens: number,
): Promise<string> {
  return generateAndSanitize(
    client,
    systemPrompt,
    singleAgentUserPrompt(userPrompt),
    maxTokens,
  );
}

/**
 * Single-agent self-review: same model revises its own HTML against the brief.
 */
export async function runSingleAgentReview(
  client: ProviderClient,
  userPrompt: string,
  html: string,
  systemPrompt: string,
  maxTokens: number,
): Promise<string> {
  return generateAndSanitize(
    client,
    systemPrompt,
    singleAgentReviewUserPrompt(userPrompt, html),
    maxTokens,
  );
}
