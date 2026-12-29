import type {
  AgentMode,
  AppSettings,
  DesignSpec,
  PipelineStage,
  ProviderErrorCode,
  SlotId,
  SlotModels,
  SlotModes,
  SlotResult,
} from '../types';
import { DEFAULT_AGENT_MODES, SLOTS } from '../types';
import { createProviderClient, classifyError } from '../providers';
import { buildSystemPrompts } from './prompts';
import { runPlanner } from './planner';
import { runGenerator, runFixPass } from './generator';
import { runCritic } from './critic';
import { runSingleAgentGenerate, runSingleAgentReview } from './singleAgent';

export type PipelineCallback = (slot: SlotId, patch: Partial<SlotResult>) => void;

/** @deprecated Use PipelineCallback */
export type StageCallback = (slot: SlotId, stage: PipelineStage) => void;

function emptyErrorFields(): Pick<
  SlotResult,
  'failedStage' | 'errorCode' | 'errorStatus' | 'errorDetail'
> {
  return {
    failedStage: null,
    errorCode: null,
    errorStatus: null,
    errorDetail: null,
  };
}

function slotErrorFrom(
  err: unknown,
  failedStage: PipelineStage,
): Pick<
  SlotResult,
  'stage' | 'error' | 'failedStage' | 'errorCode' | 'errorStatus' | 'errorDetail'
> {
  const pe = classifyError(err);
  return {
    stage: 'error',
    error: pe.message,
    failedStage,
    errorCode: (pe.code ?? 'unknown') as ProviderErrorCode,
    errorStatus: pe.status ?? null,
    errorDetail: pe.detail ?? (err instanceof Error ? err.message : null),
  };
}

function baseResult(slot: SlotId, model: string, mode: AgentMode): SlotResult {
  return {
    slot,
    model,
    mode,
    stage: 'idle',
    spec: null,
    html: null,
    error: null,
    ...emptyErrorFields(),
    fixed: false,
  };
}

async function runMultiAgentSlot(
  client: ReturnType<typeof createProviderClient>,
  userPrompt: string,
  settings: AppSettings,
  notify: (stage: PipelineStage, patch?: Partial<SlotResult>) => void,
  setStage: (stage: PipelineStage) => void,
): Promise<Pick<SlotResult, 'spec' | 'html' | 'fixed'>> {
  const prompts = buildSystemPrompts(settings.promptGuidance);

  setStage('planning');
  notify('planning', emptyErrorFields());
  const spec: DesignSpec = await runPlanner(client, userPrompt, prompts.planner);

  setStage('generating');
  notify('generating');
  let html = await runGenerator(client, spec, prompts.generator, settings.maxTokens);

  setStage('critiquing');
  notify('critiquing');
  const verdict = await runCritic(client, spec, html, prompts.critic);

  let fixed = false;
  if (verdict.status === 'needs_fix') {
    setStage('fixing');
    notify('fixing');
    html = await runFixPass(
      client,
      spec,
      html,
      verdict.instructions,
      prompts.fix,
      settings.maxTokens,
    );
    fixed = true;
  }

  return { spec, html, fixed };
}

async function runSingleAgentSlot(
  client: ReturnType<typeof createProviderClient>,
  userPrompt: string,
  settings: AppSettings,
  notify: (stage: PipelineStage, patch?: Partial<SlotResult>) => void,
  setStage: (stage: PipelineStage) => void,
): Promise<Pick<SlotResult, 'spec' | 'html' | 'fixed'>> {
  const prompts = buildSystemPrompts(settings.promptGuidance);

  setStage('generating');
  notify('generating', emptyErrorFields());
  let html = await runSingleAgentGenerate(
    client,
    userPrompt,
    prompts.singleAgent,
    settings.maxTokens,
  );

  setStage('reviewing');
  notify('reviewing');
  html = await runSingleAgentReview(
    client,
    userPrompt,
    html,
    prompts.singleReview,
    settings.maxTokens,
  );

  return { spec: null, html, fixed: false };
}

/**
 * Run one design slot in the selected mode:
 * multi: Planner → Generator → Critic → (optional) Fix pass
 * single: one agent generate → self-review
 */
export async function runSlotPipeline(
  slot: SlotId,
  apiKey: string,
  model: string,
  userPrompt: string,
  settings: AppSettings,
  mode: AgentMode = 'multi',
  onUpdate?: PipelineCallback,
): Promise<SlotResult> {
  const notify = (stage: PipelineStage, patch: Partial<SlotResult> = {}) =>
    onUpdate?.(slot, { stage, mode, ...patch });

  const base = baseResult(slot, model, mode);

  if (!apiKey.trim()) {
    const errPatch = {
      stage: 'error' as const,
      error: 'No OpenRouter API key. Add one in Settings.',
      failedStage: 'idle' as const,
      errorCode: 'auth' as const,
      errorStatus: null,
      errorDetail: null,
    };
    notify('error', errPatch);
    return { ...base, ...errPatch };
  }

  if (!model.trim()) {
    const errPatch = {
      stage: 'error' as const,
      error: 'Select a model for this design slot.',
      failedStage: 'idle' as const,
      errorCode: 'unknown' as const,
      errorStatus: null,
      errorDetail: null,
    };
    notify('error', errPatch);
    return { ...base, ...errPatch };
  }

  let currentStage: PipelineStage = mode === 'single' ? 'generating' : 'planning';

  try {
    const client = createProviderClient(slot, apiKey, model, settings.maxTokens);
    const setStage = (stage: PipelineStage) => {
      currentStage = stage;
    };

    const outcome =
      mode === 'single'
        ? await runSingleAgentSlot(client, userPrompt, settings, notify, setStage)
        : await runMultiAgentSlot(client, userPrompt, settings, notify, setStage);

    notify('done', {
      spec: outcome.spec,
      html: outcome.html,
      error: null,
      ...emptyErrorFields(),
      fixed: outcome.fixed,
    });
    return {
      slot,
      model,
      mode,
      stage: 'done',
      spec: outcome.spec,
      html: outcome.html,
      error: null,
      ...emptyErrorFields(),
      fixed: outcome.fixed,
    };
  } catch (err) {
    const errPatch = slotErrorFrom(err, currentStage);
    notify('error', errPatch);
    return { ...base, ...errPatch, fixed: false };
  }
}

/**
 * Run selected slots in parallel. API calls are serialized globally via the
 * request queue. Unselected slots keep their previous results from `baseline`.
 */
export async function runAllPipelines(
  settings: AppSettings,
  slotModels: SlotModels,
  userPrompt: string,
  slotsToRun: SlotId[],
  baseline: SlotResult[],
  onUpdate?: PipelineCallback,
  slotModes: SlotModes = DEFAULT_AGENT_MODES,
): Promise<SlotResult[]> {
  const key = settings.openRouterKey;
  const baselineBySlot = new Map(baseline.map((r) => [r.slot, r]));

  if (slotsToRun.length === 0) {
    return SLOTS.map(
      (slot) =>
        baselineBySlot.get(slot) ??
        baseResult(slot, slotModels[slot], slotModes[slot]),
    );
  }

  const settled = await Promise.allSettled(
    slotsToRun.map((slot) =>
      runSlotPipeline(
        slot,
        key,
        slotModels[slot],
        userPrompt,
        settings,
        slotModes[slot],
        onUpdate,
      ),
    ),
  );

  const runResults = new Map<SlotId, SlotResult>();
  slotsToRun.forEach((slot, index) => {
    const result = settled[index];
    if (result.status === 'fulfilled') {
      runResults.set(slot, result.value);
      return;
    }
    const failedStage: PipelineStage =
      slotModes[slot] === 'single' ? 'generating' : 'planning';
    const errPatch = slotErrorFrom(result.reason, failedStage);
    onUpdate?.(slot, { ...errPatch, mode: slotModes[slot] });
    runResults.set(slot, {
      ...baseResult(slot, slotModels[slot], slotModes[slot]),
      ...errPatch,
      fixed: false,
    });
  });

  return SLOTS.map(
    (slot) =>
      runResults.get(slot) ??
      baselineBySlot.get(slot) ??
      baseResult(slot, slotModels[slot], slotModes[slot]),
  );
}
