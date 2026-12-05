/**
 * Intent layer: classifyIntent(raw) -> IntentResult (schemas/intent.ts). Its parts:
 *
 *   scrubSecrets(raw)        secrets.ts    pasted phrases / keys -> "<SECRET>" (run first)
 *   normalise(text)          normalise/    block 0, parity with the Python reference
 *   planTasks(text, classify) splitter.ts  block 1: split, inherit, undo
 *   IntentModel.classify     model.ts      blocks 2–4: encoder, heads, lexical, decision
 *   slotsForTask             ../slots/     slot filling, needs_info questions
 */
export { MAX_INPUT_CHARS, classifyIntent, configureIntent } from "./classify";
export { ASSET_FILES, nodeAssetSource, onceJson, urlAssetSource, type AssetSource } from "./assets";
export { type Decision, type ModelStatus } from "./decision";
export { type EncoderOptions } from "./encoder";
export { IntentModel, getIntentModel, type Classification } from "./model";
export { normalise, type Entity, type NormaliseResult } from "./normalise";
export { scrubSecrets, type ScrubResult, type SecretKind } from "./secrets";
export { planTasks, splitPrompt, type Plan, type PlannedTask, type Sequencing } from "./splitter";
